// 用例编号生成（纯函数，便于自检）。
//
// 背景（批次 3 数据层修复）：旧实现用 `COUNT(*) + 1` 当序号 —— 删掉一条用例后，
// 下一次生成的编号会和已存在的编号相同（库里 C-AI-001..010，删掉 005，count=9，
// 下一条又是 C-AI-010），在 `UNIQUE (library_id, case_no)` 上撞键，整批用例回滚。
// 现在按「已有编号里的最大序号 + 1」生成；并发撞键时由调用方带退避重试。

/** 把形如 `<prefix>001` 的编号解析成数字；不符合模式返回 null。 */
export function parseCaseSeq(caseNo: string, prefix: string): number | null {
  const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp(`^${escaped}(\\d+)$`).exec(String(caseNo ?? '').trim());
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
}

/** 下一个可用序号 = 已有同前缀编号的最大序号 + 1（没有则 1）。 */
export function nextCaseSeq(existing: string[], prefix: string): number {
  let max = 0;
  for (const no of existing ?? []) {
    const n = parseCaseSeq(no, prefix);
    if (n !== null && n > max) max = n;
  }
  return max + 1;
}

/** 格式化编号：`C-AI-` + 3 位补零。 */
export function formatCaseNo(prefix: string, seq: number, pad = 3): string {
  return `${prefix}${String(seq).padStart(pad, '0')}`;
}

/** 是否唯一键冲突（SQLite / MySQL 两套文案）。 */
export function isUniqueViolation(e: unknown): boolean {
  const msg = String((e as Error)?.message ?? '');
  return /UNIQUE constraint failed|Duplicate entry|ER_DUP_ENTRY/i.test(msg);
}
