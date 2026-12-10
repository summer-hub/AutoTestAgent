// 双栈 schema 一致性自检（批次 3）：MySQL DDL 与 SQLite DDL 不许悄悄漂移。
//
// 守三类漂移（都是"只有切到 MySQL 才炸"的类型）：
//   1) 表集合不同：某张表只在一边有 → 迁移/建表后另一栈直接少功能；
//   2) 列集合不同：INSERT 按列名写，少一列就是 Unknown column；
//   3) MySQL 侧「NOT NULL 且无 DEFAULT」的列：INSERT 一旦省略就报 1364。
//      这类列必须显式登记（说明哪处 INSERT 提供了值），新增时必须同步更新；
//      SQLite 侧这些列通常有 DEFAULT，所以只有 MySQL 会出问题 —— 这正是漏检的地方。
//
// 用法：node scripts/verify-schema-sync.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const MYSQL_DDL = path.join(root, 'src', 'db', 'schema.ts');
const SQLITE_DDL = path.join(root, 'src', 'db', 'schema-sqlite.ts');

let fail = 0;
const check = (ok, label, extra = '') => {
  if (!ok) fail++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra ? `  ${extra}` : ''}`);
};

/** 极简 DDL 解析：只关心表名 / 列名 / NOT NULL / DEFAULT。 */
export function parseSchema(file) {
  const text = fs.readFileSync(file, 'utf8');
  const re = /CREATE TABLE IF NOT EXISTS (\w+) \(([\s\S]*?)\n\)/g;
  const tables = new Map();
  let m;
  while ((m = re.exec(text))) {
    const [, name, body] = m;
    const cols = [];
    for (const rawLine of body.split('\n')) {
      const line = rawLine.trim();
      if (!line || line.startsWith('--')) continue;
      if (/^(PRIMARY KEY|UNIQUE|KEY|INDEX|CONSTRAINT|FOREIGN)\b/i.test(line)) continue;
      const col = /^`?([A-Za-z_][A-Za-z0-9_]*)`?\s+[A-Za-z]/.exec(line);
      if (!col) continue;
      const rest = line.slice(col[0].length);
      cols.push({
        name: col[1],
        notNull: /\bNOT\s+NULL\b/i.test(rest),
        hasDefault: /\bDEFAULT\b/i.test(rest),
      });
    }
    tables.set(name, cols);
  }
  return tables;
}

/**
 * MySQL 侧 NOT NULL 且无 DEFAULT 的列：INSERT 必须显式提供值。
 * 每一条都要写明「由谁提供」，否则切换 MySQL 后会在运行期报 1364。
 */
const MYSQL_STRICT_INSERT_REQUIRED = new Set([
  // 全部在 INSERT 里显式提供值（漏一个就是切 MySQL 后的 1364）
  'cases.demo_patch_json',        // POST /cases、Excel 导入、insertDraftCases 写 '[]'
  'cases.oracle_json',            // 同上（生成端写真实判据，其余写 '[]'）
  'cases.symptom',                // POST /cases 显式写 ''
  'agent_bindings.params_json',   // saveBinding 写入 JSON
  'human_queue.resolution',       // 入队时写 ''
  'issue_tickets.root_cause_json', // 建单写 '{}'
  'issue_tickets.evidence_json',  // 建单写 '[]'
  'issue_tickets.verification_json', // 建单写 '{}'
  'issue_tickets.verdict',        // 建单写 ''
]);

const mysql = parseSchema(MYSQL_DDL);
const sqlite = parseSchema(SQLITE_DDL);
check(mysql.size > 0 && sqlite.size > 0, '解析出双栈 DDL', `mysql=${mysql.size} sqlite=${sqlite.size}`);

// 1) 表集合
const onlyMysql = [...mysql.keys()].filter((t) => !sqlite.has(t));
const onlySqlite = [...sqlite.keys()].filter((t) => !mysql.has(t));
check(onlyMysql.length === 0, '★ 没有「只在 MySQL 有」的表', onlyMysql.join(', '));
check(onlySqlite.length === 0, '★ 没有「只在 SQLite 有」的表', onlySqlite.join(', '));

// 2) 列集合
const colDiffs = [];
for (const [table, myCols] of mysql) {
  const sqCols = sqlite.get(table);
  if (!sqCols) continue;
  const myNames = new Set(myCols.map((c) => c.name));
  const sqNames = new Set(sqCols.map((c) => c.name));
  const missInSqlite = [...myNames].filter((c) => !sqNames.has(c));
  const missInMysql = [...sqNames].filter((c) => !myNames.has(c));
  if (missInSqlite.length || missInMysql.length) {
    colDiffs.push(`${table}: sqlite缺[${missInSqlite.join(',')}] mysql缺[${missInMysql.join(',')}]`);
  }
}
check(colDiffs.length === 0, '★ 同表列集合一致（少列会让 INSERT 直接报错）', colDiffs.slice(0, 4).join(' | '));

// 3) 双栈默认值漂移：SQLite 有 DEFAULT、MySQL 却是 NOT NULL 无 DEFAULT
//    这才是真正会炸的组合 —— 代码按 SQLite 的习惯省略该列时，MySQL 直接 1364。
const allStrict = [];
for (const [table, cols] of mysql) {
  for (const c of cols) if (c.notNull && !c.hasDefault) allStrict.push(`${table}.${c.name}`);
}
const drift = [];
for (const [table, myCols] of mysql) {
  const sq = new Map((sqlite.get(table) ?? []).map((c) => [c.name, c]));
  for (const c of myCols) {
    const s = sq.get(c.name);
    if (!s) continue;
    if (c.notNull && !c.hasDefault && s.hasDefault) drift.push(`${table}.${c.name}`);
  }
}
const unlisted = drift.filter((k) => !MYSQL_STRICT_INSERT_REQUIRED.has(k));
const stale = [...MYSQL_STRICT_INSERT_REQUIRED].filter((k) => !drift.includes(k));
check(unlisted.length === 0,
  '★ 新增「SQLite 有默认值 / MySQL 没默认值」的漂移列必须登记（否则切库后 1364）',
  unlisted.slice(0, 6).join(', '));
check(stale.length === 0, '白名单里没有过期项（列已加 DEFAULT 或已删除）', stale.join(', '));

// 4) 这些列在 SQLite 侧必须存在（两栈同名，代码才能一套 SQL 跑两边）
const missingInSqlite = drift.filter((k) => {
  const [table, col] = k.split('.');
  return !(sqlite.get(table) ?? []).some((c) => c.name === col);
});
check(missingInSqlite.length === 0, '★ 漂移列在 SQLite 侧同名存在', missingInSqlite.join(', '));

console.log(`\n表 ${mysql.size} / 列差异 ${colDiffs.length} / MySQL 严格列 ${allStrict.length}（其中双栈漂移 ${drift.length}，已登记 ${MYSQL_STRICT_INSERT_REQUIRED.size}）`);
console.log(fail === 0 ? '全部通过' : `${fail} 项失败`);
process.exit(fail === 0 ? 0 : 1);
