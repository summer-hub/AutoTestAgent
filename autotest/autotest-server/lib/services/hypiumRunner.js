// Hypium 脚本运行器：python main.py <module> 单用例真机执行 + xdevice 结果解析
// 供 执行计划(planExecutor) 与 自动化脚本页单脚本执行(/scripts/run) 共用
import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
const execFileAsync = promisify(execFile);
/**
 * 杀掉整棵进程树（超时/取消时用）。
 *
 * 为什么需要：Windows 上 python/hvigorw 会再拉起 hdc / java / node 子进程，
 * 只 kill 直接子进程会留下孤儿 —— 它们继续占着真机，下一条用例 `hdc` 连不上设备，
 * 表现为"超时之后所有执行都失败"，看起来像设备问题。
 * Windows 用 `taskkill /T /F`（树杀），POSIX 退化为 kill 直接子进程（尽力而为）。
 */
export function killProcessTree(pid) {
    if (!pid)
        return;
    try {
        if (process.platform === 'win32') {
            spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', timeout: 10_000 });
        }
        else {
            process.kill(pid, 'SIGKILL');
        }
    }
    catch { /* 进程可能已退出 */ }
}
/**
 * 候选解释器（按优先级）：
 *   1. `AUTOTEST_PYTHON`（显式指定，最高优先级，可写 `py -3.10` 这类带参数形式）
 *   2. PATH 上的 python / python3
 *   3. Windows 的 py 启动器（py -3.10 / py -3 / py）
 *   4. `py -0p` 列出的绝对路径 + 常见安装目录（批次 4：启动器注册可能失效）
 *
 * 全局安装的 hypium 常常只装在某个具体版本里（本机：python=3.13 没有 hypium，
 * hypium 6.1.0.210 只在 Python310），所以**必须探测 hypium 而不是只看 python 是否存在**。
 * 另外 `py -3.10` 依赖启动器的版本注册：机器上装了新版 Python 后，旧版本可能仍可用但
 * 启动器已找不到它（实测：py -3.10 报 "No suitable Python runtime found"，而
 * D:\Programs\Python\Python310\python.exe 里 hypium 好好的）。所以候选里必须有绝对路径。
 */
function pythonCandidates() {
    const out = [];
    const seen = new Set();
    const push = (parts) => {
        const key = parts.join(' ').toLowerCase();
        if (!parts[0] || seen.has(key))
            return;
        seen.add(key);
        out.push(parts);
    };
    const explicit = (process.env.AUTOTEST_PYTHON || '').trim();
    if (explicit)
        push(explicit.split(/\s+/));
    push(['python']);
    push(['python3']);
    if (process.platform === 'win32') {
        for (const v of ['-3.10', '-3.11', '-3.12', '-3'])
            push(['py', v]);
        push(['py']);
        // 启动器仍可用时，`py -0p` 能列出真实安装路径（launcher 失效时这段拿不到东西，退化为下面的目录探测）
        try {
            const r = spawnSync('py', ['-0p'], { encoding: 'utf8', timeout: 8000 });
            for (const line of String(r.stdout ?? '').split(/\r?\n/)) {
                const m = line.match(/([A-Za-z]:\\[^\s]+?python\.exe)/i);
                if (m)
                    push([m[1]]);
            }
        }
        catch { /* 没有启动器就跳过 */ }
        // 常见安装目录（含本机实测布局 D:\Programs\Python\Python310）
        const roots = [
            'D:\\Programs\\Python\\Python310',
            'C:\\Programs\\Python\\Python310',
            `${process.env.LOCALAPPDATA ?? ''}\\Programs\\Python\\Python310`,
        ];
        for (const root of roots) {
            if (!root || root.startsWith('\\'))
                continue;
            for (const name of ['python.exe', 'python3.exe'])
                push([path.join(root, name)]);
        }
    }
    return out;
}
/** 探测一个解释器：能否运行、版本、是否装了 hypium。 */
async function probePython(parts) {
    const cmd = parts.join(' ');
    try {
        const [head, ...rest] = parts;
        // 同时拿到版本与 hypium 可用性（一次调用，避免多次启动解释器）
        const { stdout } = await execFileAsync(head, [...rest, '-c', 'import sys;v=sys.version.split()[0]\ntry:\n import hypium\nexcept Exception:\n print(v+"|NO")\nelse:\n print(v+"|OK")'], { timeout: 20000 });
        const line = (stdout || '').trim().split(/\r?\n/).pop() || '';
        const [version, flag] = line.split('|');
        if (!version)
            return null;
        return { parts, cmd, version, hasHypium: flag === 'OK' };
    }
    catch {
        return null;
    }
}
/** 探测本机可用的解释器清单（按优先级，含 hypium 可用性）。 */
export async function probePythons() {
    const seen = new Set();
    const found = [];
    for (const parts of pythonCandidates()) {
        const key = parts.map((p) => p.toLowerCase()).join(' ');
        if (seen.has(key))
            continue;
        seen.add(key);
        const p = await probePython(parts);
        if (p)
            found.push(p);
    }
    return found;
}
/**
 * 检测可用于执行 Hypium 脚本的 Python 命令。
 *
 * **优先返回装了 hypium 的解释器**；若一个都没有，则返回 null（调用方据此如实失败）。
 * 不返回"能跑但没有 hypium"的解释器——那只会让脚本跑到 `import hypium` 才炸，
 * 报错信息还指向脚本而不是环境（用户看到的是 ModuleNotFoundError，难以定位）。
 */
export async function detectPython() {
    const found = await probePythons();
    const ok = found.find((p) => p.hasHypium);
    return ok ? ok.cmd : null;
}
/** 探测结果的**人类可读**说明：用于失败时写清"到底缺什么"，而不是笼统一句"未检测到 Python"。 */
export function describePythonProbe(found) {
    if (found.length === 0) {
        return '未检测到任何 Python 解释器（试过 python / python3 / py）。Hypium 脚本执行需要 Python + hypium，请安装后重试，或用 AUTOTEST_PYTHON 指定解释器路径。';
    }
    const list = found.map((p) => `${p.cmd}（Python ${p.version}，${p.hasHypium ? '有 hypium' : '无 hypium'}）`).join('；');
    return `检测到 Python 但都没有安装 hypium：${list}。hypium 通常只装在某个具体版本里（例如本机仅有 D:\\Programs\\Python\\Python310）。请在该解释器里 \`pip install hypium\`，或用 AUTOTEST_PYTHON 指向它（如 AUTOTEST_PYTHON="py -3.10"）。`;
}
/** 运行单个 Hypium 模块并解析结果 XML（result/<module>.xml）。 */
export async function runHypiumModule(pythonCmd, projDir, moduleStem, timeoutMs) {
    const mainFile = path.join(projDir, 'main.py');
    let src = fs.existsSync(mainFile) ? fs.readFileSync(mainFile, 'utf8') : '';
    if (!src.includes('sys.argv')) {
        fs.writeFileSync(mainFile, [
            '# -*- coding: utf-8 -*-',
            'import sys',
            'from xdevice.__main__ import main_process',
            '',
            'if __name__ == "__main__":',
            '  module = "PLACEHOLDER"',
            '  if len(sys.argv) > 1:',
            '    module = sys.argv[1]',
            '  main_process(f"run -l {module} -ta agent_mode:bin;screenshot:true")',
            '',
        ].join('\n'), 'utf8');
    }
    const reportsDir = path.join(projDir, 'reports');
    const knownReports = new Set(fs.existsSync(reportsDir) ? fs.readdirSync(reportsDir) : []);
    let stdout = '';
    /** 进程被终止（超时 / 收到信号）——本次不可能产出可信报告，必须直接判失败 */
    let processFailure = '';
    try {
        // pythonCmd 可能带参数（如 `py -3.10`），必须拆开传，不能整串当可执行文件
        const [head, ...pre] = pythonCmd.split(/\s+/).filter(Boolean);
        stdout = await new Promise((resolve, reject) => {
            let timedOut = false;
            let timer;
            const child = execFile(head, [...pre, 'main.py', moduleStem], { cwd: projDir, maxBuffer: 32 * 1024 * 1024 }, (err, out, errOut) => {
                if (timer)
                    clearTimeout(timer);
                const merged = (out || '') + (errOut || '');
                if (err) {
                    // 超时是我们自己判的（execFile 不再设 timeout：它只会杀直接子进程，留下孤儿占着真机）
                    reject(Object.assign(err, {
                        stdout: merged, stderr: '',
                        killed: timedOut || err.killed === true,
                        signal: timedOut ? 'timeout' : err.signal,
                    }));
                    return;
                }
                resolve(merged);
            });
            timer = setTimeout(() => {
                timedOut = true;
                killProcessTree(child.pid);
            }, timeoutMs);
            child.on('error', () => { if (timer)
                clearTimeout(timer); });
        });
    }
    catch (e) {
        const err = e;
        stdout = (err.stdout || '') + (err.stderr || '') + `\n[process] ${err.message ?? ''}`;
        if (err.killed === true) {
            processFailure = `执行进程被终止（超时 ${Math.round(timeoutMs / 1000)}s 或收到 ${err.signal ?? 'SIGTERM'}）`;
        }
    }
    // 只认本次新生成的报告目录（本轮修复）：
    //   - 以前 fresh 为空会回退到「目录名排序最后一个」= 上一轮的报告，导致超时/被杀被解析成上一轮的 passed；
    //   - 现在 fresh 为空一律 failed，不给任何"借用旧结果"的机会。
    const fresh = fs.existsSync(reportsDir)
        ? fs.readdirSync(reportsDir).filter((d) => {
            if (knownReports.has(d))
                return false;
            try {
                return fs.statSync(path.join(reportsDir, d)).isDirectory();
            }
            catch {
                return false;
            }
        })
        : [];
    if (fresh.length === 0) {
        return {
            status: 'failed',
            log: `本次未生成报告目录（${processFailure || '进程未产出报告'}）—— 不能拿历史报告冒充本次结果；输出尾部：${stdout.slice(-400)}`,
            reportDir: '',
        };
    }
    const reportDir = path.join(reportsDir, fresh.sort().pop());
    if (processFailure) {
        return {
            status: 'failed',
            log: `${processFailure}：本次报告可能不完整，判失败；输出尾部：${stdout.slice(-400)}`,
            reportDir,
        };
    }
    return parseHypiumReport(reportDir, moduleStem, stdout);
}
/** XML 实体的反向解码（报告里的 message 是转义过的，含 &#10; 换行与 &gt; 等）。 */
function decodeXmlText(s) {
    return s
        .replace(/&#(\d+);/g, (_m, d) => String.fromCharCode(Number(d)))
        .replace(/&#x([0-9a-f]+);/gi, (_m, h) => String.fromCharCode(parseInt(h, 16)))
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
        .replace(/&amp;/g, '&');
}
/**
 * 解析 Hypium 运行报告。
 *
 * ⚠️ 真实布局与早期假设不同（实测 xdevice 6.0.7.210）：
 *   真：`reports/<时间戳>/summary_report.xml`（还有 details/、log/、result/）
 *   旧假设：`reports/latest/result/<module>.xml` —— **不存在**，于是所有执行都被报成
 *   "未找到结果报告"，真正的失败原因（比如设备锁屏导致启动失败）被埋在日志里看不见。
 * 这里两种布局都认，并且**把失败原因原文提出来**。
 */
export function parseHypiumReport(reportDir, moduleStem, stdout) {
    const attrOf = (xml, k) => new RegExp(`${k}="([^"]*)"`).exec(xml)?.[1] ?? '';
    // 1) 找结果文件：summary_report.xml 优先，其次 result/<module>.xml，再退到任意 result/*.xml
    const candidates = [
        path.join(reportDir, 'summary_report.xml'),
        path.join(reportDir, 'result', `${moduleStem}.xml`),
        path.join(reportDir, 'result', 'summary_report.xml'),
    ];
    let resultXml = candidates.find((p) => fs.existsSync(p)) ?? '';
    if (!resultXml) {
        const resultDir = path.join(reportDir, 'result');
        if (fs.existsSync(resultDir)) {
            const any = fs.readdirSync(resultDir).filter((f) => f.endsWith('.xml')).sort()[0];
            if (any)
                resultXml = path.join(resultDir, any);
        }
    }
    if (!resultXml) {
        return {
            status: 'failed',
            log: `未找到结果报告（目录 ${reportDir}）；可能是 hypium/xdevice 未真正执行，输出尾部：${stdout.slice(-400)}`,
            reportDir,
        };
    }
    const xml = fs.readFileSync(resultXml, 'utf8');
    // 2) 该模块的用例条目（summary_report.xml 里每个模块一条）
    //    必须**精确匹配**：找不到就是"四方一致性"破了，绝不能拿别的模块条目顶替 ——
    //    那等于用别的用例的结果冒充这一条（最隐蔽的假通过之一）。
    const testcases = [...xml.matchAll(/<testcase\b[^>]*>/g)].map((m) => m[0]);
    const mine = testcases.find((t) => attrOf(t, 'classname') === moduleStem || attrOf(t, 'name') === moduleStem) ?? '';
    const message = decodeXmlText(mine ? attrOf(mine, 'message') : attrOf(xml, 'message')).trim();
    const failures = Number(attrOf(xml, 'failures') || 0) + Number(attrOf(xml, 'errors') || 0);
    const tests = attrOf(xml, 'tests') || String(testcases.length || '?');
    const time = mine ? attrOf(mine, 'time') : attrOf(xml, 'time');
    // 3) 一条 testcase 都没有 / tests=0：什么都没执行，不能算通过（本轮修复）
    //    被 kill 的进程常留下只有 <testsuite tests="0" failures="0"> 的骨架 XML，
    //    旧逻辑直接落到 passed，日志还写"通过（0 tests, 0s）"。
    const testsNum = Number(attrOf(xml, 'tests'));
    if (testcases.length === 0) {
        return {
            status: 'failed',
            log: `报告里没有任何 <testcase> 条目（tests=${attrOf(xml, 'tests') || '?'}）—— 一条用例都没执行不能算通过；报告：${path.basename(resultXml)}`,
            reportDir,
        };
    }
    if (Number.isFinite(testsNum) && testsNum === 0) {
        return {
            status: 'failed',
            log: `报告 tests=0（一条用例都没执行）—— 不能算通过；报告：${path.basename(resultXml)}`,
            reportDir,
        };
    }
    // 4) 模块名对不上：四方一致性破了（文件名 / 类名 / -l 任意一处不一致都会这样）
    if (!mine) {
        const names = testcases.map((t) => attrOf(t, 'classname') || attrOf(t, 'name')).filter(Boolean);
        return {
            status: 'failed',
            log: `报告里没有模块 ${moduleStem}（报告里是：${names.join(', ') || '无'}）—— 检查文件名 / Python 类名 / -l 参数是否一致（四方一致性）；报告见 ${path.basename(resultXml)}`,
            reportDir,
        };
    }
    // 4) 环境不可用 / 失败 / 通过
    if (attrOf(xml, 'unavailable') === '1') {
        return { status: 'failed', log: `环境不可用：${message || '设备条件不满足'}`, reportDir };
    }
    const moduleResult = mine ? attrOf(mine, 'result') : '';
    if (failures > 0 || moduleResult === 'false') {
        return {
            status: 'failed',
            log: `Hypium 执行失败（failures/errors=${failures}）${message ? `：${message.slice(0, 400)}` : ''}${stdout.length > 0 ? `；输出尾部：${stdout.slice(-200)}` : ''}`,
            reportDir,
        };
    }
    return { status: 'passed', log: `Hypium 通过（${tests} tests, ${time || '0'}s）`, reportDir };
}
