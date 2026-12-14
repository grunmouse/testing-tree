#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const recast = require('recast');

const b = recast.types.builders;
const SUITE_NAMES = new Set(['describe', 'context']);
const TEST_NAMES = new Set(['it', 'specify']);
const HOOK_NAMES = new Set(['before', 'beforeEach', 'after', 'afterEach']);
const SEP = '::';

// --- 1. Утилиты разбора AST ---

function getCallInfo(stmt) {
  if (!stmt || stmt.type !== 'ExpressionStatement') return null;
  const expr = stmt.expression;
  if (!expr || expr.type !== 'CallExpression') return null;

  const chain = [];
  let curr = expr.callee;
  while (curr) {
    if (curr.type === 'MemberExpression' && !curr.computed && curr.property.type === 'Identifier') {
      chain.unshift(curr.property.name);
      curr = curr.object;
    } else if (curr.type === 'Identifier') {
      chain.unshift(curr.name);
      break;
    } else {
      return null;
    }
  }

  const root = chain[0];
  const modifiers = chain.slice(1);

  if (SUITE_NAMES.has(root)) return { kind: 'suite', root, modifiers, expr };
  if (TEST_NAMES.has(root)) return { kind: 'test', root, modifiers, expr };
  if (HOOK_NAMES.has(root)) return { kind: 'hook', root, modifiers, expr };
  return null;
}

function getTitle(callExpr) {
  const arg = callExpr.arguments[0];
  if (!arg) return '<unnamed>';
  if (arg.type === 'Literal' && typeof arg.value === 'string') {
    return arg.value;
  }
  return recast.print(arg).code;
}

function getCallbackBody(callExpr) {
  const fn = callExpr.arguments[1];
  if (!fn) return null;
  if (
    (fn.type === 'ArrowFunctionExpression' || fn.type === 'FunctionExpression') &&
    fn.body &&
    fn.body.type === 'BlockStatement'
  ) {
    return fn.body.body;
  }
  return null;
}

function parseStatements(stmts) {
  const nodes = [];
  const hooks = [];

  for (let i = 0; i < stmts.length; i++) {
    const stmt = stmts[i];
    const info = getCallInfo(stmt);
    if (!info) continue;

    if (info.kind === 'hook') {
      hooks.push(info.root);
      continue;
    }

    const node = {
      kind: info.kind,
      root: info.root,
      title: getTitle(info.expr),
      modifiers: info.modifiers,
      stmt,
      parentArray: stmts,
      children: [],
      hooks: []
    };

    if (info.kind === 'suite') {
      const body = getCallbackBody(info.expr);
      if (body) {
        const parsed = parseStatements(body);
        node.children = parsed.nodes;
        node.hooks = parsed.hooks;
      }
    }

    nodes.push(node);
  }

  return { nodes, hooks };
}

function parseTestFile(filePath) {
  const code = fs.readFileSync(filePath, 'utf8');
  const ast = recast.parse(code);
  const { nodes, hooks } = parseStatements(ast.program.body);
  return { ast, nodes, hooks };
}

// --- 2. Поиск по пути и очистка модификаторов ---

function findNodeByPath(nodes, targetPath) {
  const parts = targetPath.split(SEP).filter(Boolean);
  let currentList = nodes;
  let found = null;
  const ancestors = [];

  for (const part of parts) {
    found = currentList.find(n => n.title === part);
    if (!found) return null;
    ancestors.push(found);
    currentList = found.children;
  }

  // ancestors без последнего элемента — это цепочка родителей
  ancestors.pop();
  return { node: found, ancestors };
}

function stripModifiersDeep(stmt) {
  const info = getCallInfo(stmt);
  if (!info) return;

  if (info.modifiers.length > 0) {
    // Сбрасываем describe.only / it.skip до чистого describe / it
    info.expr.callee = b.identifier(info.root);
  }

  if (info.kind === 'suite') {
    const body = getCallbackBody(info.expr);
    if (body) {
      for (const childStmt of body) {
        stripModifiersDeep(childStmt);
      }
    }
  }
}

// --- 3. Команда LS ---

function printTree(nodes, prefix = '') {
  nodes.forEach((node, idx) => {
    const isLast = idx === nodes.length - 1;
    const connector = isLast ? '└── ' : '├── ';
    const mods = node.modifiers.length ? ` [${node.modifiers.join(',').toUpperCase()}]` : '';
    const hooksInfo = node.hooks.length ? ` (hooks: ${node.hooks.join(', ')})` : '';
    const icon = node.kind === 'suite' ? '📦' : '🧪';

    console.log(`${prefix}${connector}${icon} ${node.title}${mods}${hooksInfo}`);

    if (node.children.length > 0) {
      const nextPrefix = prefix + (isLast ? '    ' : '│   ');
      printTree(node.children, nextPrefix);
    }
  });
}

function cmdLs(filePath) {
  const { nodes, hooks } = parseTestFile(filePath);
  if (hooks.length) {
    console.log(`⚠️  Корневые хуки: ${hooks.join(', ')}`);
  }
  printTree(nodes);
}

// --- 4. Команда EXTRACT ---

function askConfirm(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise(resolve => {
    rl.question(`${question} [y/N]: `, answer => {
      rl.close();
      resolve(answer.trim().toLowerCase() === 'y');
    });
  });
}

async function cmdExtract(filePath, targetPath, options) {
  const { ast, nodes, hooks: rootHooks } = parseTestFile(filePath);
  const match = findNodeByPath(nodes, targetPath);

  if (!match) {
    console.error(`❌ Узел не найден по пути: "${targetPath}"`);
    process.exit(1);
  }

  const { node, ancestors } = match;

  // Проверка хуков в родительских сьютах и корне файла
  const inheritedHooks = [
    ...rootHooks.map(h => `root:${h}`),
    ...ancestors.flatMap(a => a.hooks.map(h => `${a.title}:${h}`))
  ];

  if (inheritedHooks.length > 0 && !options.force) {
    console.warn(`⚠️  Внимание: родительские блоки содержат хуки (${inheritedHooks.join(', ')}).`);
    console.warn(`   Извлечение "${node.title}" может нарушить его окружение.`);
    const ok = await askConfirm('Продолжить?');
    if (!ok) {
      console.log('Операция отменена.');
      process.exit(0);
    }
  }

  // 1. Формируем AST для нового файла:
  // оставляем всё из корня исходного файла, КРОМЕ верхнеуровневых describe/it
  const headerStmts = ast.program.body.filter(stmt => {
    const info = getCallInfo(stmt);
    return !info || (info.kind !== 'suite' && info.kind !== 'test');
  });

  // Клонируем извлекаемый узел, сохраняя комментарии и очищая .only/.skip
  const clonedStmt = recast.parse(recast.print(node.stmt).code).program.body[0];
  clonedStmt.comments = node.stmt.comments;
  stripModifiersDeep(clonedStmt);

  const newProgram = b.program([...headerStmts, clonedStmt]);
  const outCode = recast.print(newProgram).code;

  fs.mkdirSync(path.dirname(path.resolve(options.out)), { recursive: true });
  fs.writeFileSync(options.out, outCode, 'utf8');
  console.log(`✅ Извлечено в ${options.out}`);

  // 2. Если это не --copy, вырезаем узел из исходного файла
  if (!options.copy) {
    const idx = node.parentArray.indexOf(node.stmt);
    if (idx !== -1) {
      node.parentArray.splice(idx, 1);
      fs.writeFileSync(filePath, recast.print(ast).code, 'utf8');
      console.log(`✂️  Узел удалён из ${filePath}`);
    }
  }
}

// --- 5. Точка входа CLI ---

async function main() {
  const args = process.argv.slice(2);
  const cmd = args[0];

  if (!cmd || cmd === '--help' || cmd === '-h') {
    console.log(`Использование:
  node test-tree.js ls <file>
  node test-tree.js extract <file> <path> -o <outFile> [--copy] [--force]

Примеры:
  node test-tree.js ls comparison.test.js
  node test-tree.js extract comparison.test.js "text-diff.js::textDiff" -o text-diff.test.js
`);
    process.exit(0);
  }

  if (cmd === 'ls') {
    const file = args[1];
    if (!file) {
      console.error('Укажите путь к файлу.');
      process.exit(1);
    }
    cmdLs(file);
  } else if (cmd === 'extract') {
    const file = args[1];
    const targetPath = args[2];
    const outIdx = args.indexOf('-o');
    const outFile = outIdx !== -1 ? args[outIdx + 1] : null;
    const copy = args.includes('--copy');
    const force = args.includes('--force');

    if (!file || !targetPath || !outFile) {
      console.error('Использование: test-tree.js extract <file> <path> -o <outFile> [--copy] [--force]');
      process.exit(1);
    }
    await cmdExtract(file, targetPath, { out: outFile, copy, force });
  } else {
    console.error(`Неизвестная команда: ${cmd}`);
    process.exit(1);
  }
}

main();
