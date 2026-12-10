/** 把形如 `<prefix>001` 的编号解析成数字；不符合模式返回 null。 */
export declare function parseCaseSeq(caseNo: string, prefix: string): number | null;
/** 下一个可用序号 = 已有同前缀编号的最大序号 + 1（没有则 1）。 */
export declare function nextCaseSeq(existing: string[], prefix: string): number;
/** 格式化编号：`C-AI-` + 3 位补零。 */
export declare function formatCaseNo(prefix: string, seq: number, pad?: number): string;
/** 是否唯一键冲突（SQLite / MySQL 两套文案）。 */
export declare function isUniqueViolation(e: unknown): boolean;
