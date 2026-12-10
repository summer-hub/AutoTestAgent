import type { IncomingMessage, ServerResponse } from 'node:http';
import type { LlmCall } from '../services/llmCore.js';
/** 自检用：必须受控的路由是否都挂了闸门。 */
export declare function auditApprovalCoverage(): {
    missing: string[];
    unclassifiedDeletes: string[];
    gated: string[];
};
/**
 * 错误响应的对外形状（批次 6）。
 * 4xx：把可操作的说明原样回给调用方。
 * 5xx：只回通用文案 + ref —— 内部异常文本（SQL、路径、内部标识）属于信息泄露面，
 *      详情只进服务端日志，用户凭 ref 排查。
 */
export declare function httpErrorPayload(statusCode: number, e: unknown, ref?: string): {
    error: string;
    message: string;
    statusCode: number;
    ref?: string;
};
/** 组装 API 分发 handler（挂到 ctx.webServer） */
export declare function makeApiHandler(llm: LlmCall): (req: IncomingMessage, res: ServerResponse) => Promise<void>;
