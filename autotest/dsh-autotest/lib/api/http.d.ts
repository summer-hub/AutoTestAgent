import type { IncomingMessage, ServerResponse } from 'node:http';
import type { LlmCall } from '../services/llmCore.js';
/** 自检用：必须受控的路由是否都挂了闸门。 */
export declare function auditApprovalCoverage(): {
    missing: string[];
    unclassifiedDeletes: string[];
    gated: string[];
};
/** 组装 API 分发 handler（挂到 ctx.webServer） */
export declare function makeApiHandler(llm: LlmCall): (req: IncomingMessage, res: ServerResponse) => Promise<void>;
