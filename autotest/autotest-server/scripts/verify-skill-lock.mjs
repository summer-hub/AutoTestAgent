// 技能供应链锁自检（verify:skill-lock，离线可跑，只读真实 skills/，篡改测试在临时副本上进行）：
//  1. 仓库 skills/ 与 skills-lock.json 一致（verified = 锁内技能数，无异常项）
//  2. 篡改检出：副本改一个字节 → 该技能 tampered 且 changedFiles 指到具体文件
//  3. 新增未锁定：副本加一个新技能 → unlocked
//  4. 缺失检出：副本删一个技能 → missing
//  5. 无锁文件：全部 unlocked 且 lockFile=null
//  6. isSkillTrusted：enforce=false 时 tampered 仍放行（仅告警）；enforce=true 时拒绝、verified 放行
// 用法：npm run build && npm run verify:skill-lock
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let fail = 0;
const check = (ok, label, extra = '') => {
  if (!ok) fail++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra ? `  ${extra}` : ''}`);
};

const { verifySkillLock, isSkillTrusted, skillsRoot } = await import('../lib/services/skillLock.js');
const { setSetting } = await import('../lib/services/settings.js');

// ---------- 1. 真实仓库 skills/ 与锁一致 ----------
const realRoot = skillsRoot();
check(realRoot !== null, '解析到 skills 目录（仓库/独立版布局）', String(realRoot));
const real = verifySkillLock();
check(real.lockFile !== null, '锁文件存在', String(real.lockFile));
check(real.checked > 0 && real.verified === real.checked, '全部纳管技能 digest 一致', `verified=${real.verified}/${real.checked}`);
check(real.tampered.length === 0 && real.unlocked.length === 0 && real.missing.length === 0, '无 tampered/unlocked/missing',
  `tampered=${real.tampered.length} unlocked=${real.unlocked.length} missing=${real.missing.length}`);
check(Array.isArray(real.extras), '★ 未纳管的本地技能归入 extras（不参与校验、不影响 CI）', `extras=${real.extras.length}`);
check(real.enforce === false, '默认 skills.lockEnforce=false（告警不拦截）');

// ---------- 临时副本工厂（篡改测试绝不碰真实 skills/） ----------
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'autotest-skilllock-'));

/** 副本里复制的技能：只复制「纳管清单」里的（本地可能有上百 MB 的额外技能，复制它们既慢又没必要）。 */
function managedNames(rootDir) {
  try {
    const lock = JSON.parse(fs.readFileSync(path.join(rootDir, 'skills-lock.json'), 'utf8'));
    return Array.isArray(lock.managed) && lock.managed.length > 0 ? lock.managed : Object.keys(lock.skills ?? {});
  } catch {
    return [];
  }
}

function makeCopy(name = 'copy') {
  const dest = path.join(tmpRoot, name);
  fs.mkdirSync(dest, { recursive: true });
  for (const f of ['skills-lock.json', 'skills.managed.json']) {
    const src = path.join(realRoot, f);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(dest, f));
  }
  for (const n of managedNames(realRoot)) {
    fs.cpSync(path.join(realRoot, n), path.join(dest, n), { recursive: true });
  }
  return dest;
}

// ---------- 2. 篡改检出 ----------
{
  const copy = makeCopy('tampered');
  const victim = managedNames(copy)[0];
  fs.appendFileSync(path.join(copy, victim, 'SKILL.md'), '\n<!-- tampered by self-check -->\n');
  process.env.AUTOTEST_SKILLS_DIR = copy;
  const r = verifySkillLock();
  const s = r.skills.find((x) => x.name === victim);
  check(s?.status === 'tampered', `篡改检出：${victim} → tampered`);
  check(s?.changedFiles.includes('SKILL.md') === true, 'changedFiles 指到被改文件', (s?.changedFiles ?? []).join(','));
  check(r.tampered.includes(victim), '报告 tampered 列表包含该技能');
}

// ---------- 3. 新增「未纳管」技能 → extras（不是 unlocked，不影响 CI 但 enforce 下不信任） ----------
{
  const copy = makeCopy('extras');
  fs.mkdirSync(path.join(copy, 'hmos-local-extra'), { recursive: true });
  fs.writeFileSync(path.join(copy, 'hmos-local-extra', 'SKILL.md'), '---\nname: hmos-local-extra\ndescription: 本地额外技能\n---\n# x\n');
  process.env.AUTOTEST_SKILLS_DIR = copy;
  const r = verifySkillLock();
  check(r.extras.includes('hmos-local-extra'), '★ 新增未纳管技能 → extras', r.extras.join(','));
  check(r.unlocked.length === 0, '不会被误报成 unlocked（不再让 CI 因本地技能包变红）', r.unlocked.join(','));

  setSetting('skills.lockEnforce', true);
  check(isSkillTrusted('hmos-local-extra') === false, '★ enforce=true 时未纳管技能不信任（防 prompt 注入面绕过）');
  setSetting('skills.lockEnforce', false);
}

// ---------- 4. 缺失检出 ----------
{
  const copy = makeCopy('missing');
  const victim = managedNames(copy)[0];
  fs.rmSync(path.join(copy, victim), { recursive: true, force: true });
  process.env.AUTOTEST_SKILLS_DIR = copy;
  const r = verifySkillLock();
  check(r.missing.includes(victim), `缺失检出：${victim} → missing`, r.missing.join(','));
}

// ---------- 5. 无锁文件 ----------
{
  const copy = makeCopy('nolock');
  fs.rmSync(path.join(copy, 'skills-lock.json'), { force: true });
  process.env.AUTOTEST_SKILLS_DIR = copy;
  const r = verifySkillLock();
  check(r.lockFile === null, '无锁文件时 lockFile=null');
  check(r.unlocked.length === r.checked && r.checked > 0, '无锁文件时全部技能 unlocked', `unlocked=${r.unlocked.length}/${r.checked}`);
}

// ---------- 6. isSkillTrusted（enforce 语义） ----------
{
  const copy = makeCopy('enforce');
  const managed = managedNames(copy);
  const victim = managed[0];
  const good = managed[1];
  fs.appendFileSync(path.join(copy, victim, 'SKILL.md'), '\n<!-- tampered -->\n');
  process.env.AUTOTEST_SKILLS_DIR = copy;

  setSetting('skills.lockEnforce', false);
  check(isSkillTrusted(victim) === true, 'enforce=false：被篡改技能仍放行（仅告警，兼容优先）');
  check(isSkillTrusted(good) === true, 'enforce=false：正常技能放行');

  setSetting('skills.lockEnforce', true);
  check(isSkillTrusted(victim) === false, 'enforce=true：被篡改技能拒绝加载');
  check(isSkillTrusted(good) === true, 'enforce=true：digest 一致的技能放行');
  check(isSkillTrusted('no-such-skill') === false, '不存在的技能拒绝');
  const r = verifySkillLock();
  check(r.enforce === true, '报告 expose enforce=true');

  setSetting('skills.lockEnforce', false); // 复位
}

// ---------- 汇总 ----------
delete process.env.AUTOTEST_SKILLS_DIR;
console.log(fail === 0 ? '\n全部通过' : `\n${fail} 项失败`);
try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
process.exit(fail === 0 ? 0 : 1);
