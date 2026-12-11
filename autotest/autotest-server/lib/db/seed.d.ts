/**
 * 种子改名迁移（幂等，每次启动都跑）。
 *
 * 为什么独立于 seed()：seed() 只在 libraries 表为空时执行，老库上根本不会跑，
 * 于是"种子条目改名"这类调整永远落不到已有库上 —— 这正是 deepseek-reasoner
 * 改名为 deepseek-flash 时踩到的坑（新库是对的、老库还是旧名）。
 *
 * 规则：只改「仍是旧值」的种子行，用户自己改过名字/模型 ID 的条目一律不动。
 */
export declare function upgradeSeededModels(): Promise<void>;
export declare function seed(): Promise<void>;
