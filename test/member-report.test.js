const test = require('node:test');
const assert = require('node:assert/strict');
const { memberReport, reworkBriefText } = require('../orchestrator/scheduler');

test('0.8.19: the member report block is taken out of the reply and checked', () => {
  const reply = '清理完成。\n\n```agentdesk-report\n{"goal":"清理缓存","result":"done","summary":"释放 1.1 GB","changes":["~/a · 删除",3],"needsYou":""}\n```\n';
  const { output, report } = memberReport(reply);
  assert.equal(output, '清理完成。');
  assert.deepEqual(report, { goal: '清理缓存', summary: '释放 1.1 GB', result: 'done', changes: ['~/a · 删除'], needsYou: '' });
});

test('0.8.19: a broken or missing block leaves no report and does not throw', () => {
  assert.deepEqual(memberReport('只是文字'), { output: '只是文字', report: null });
  const broken = memberReport('好了\n```agentdesk-report\n{not json}\n```');
  assert.equal(broken.report, null);
  assert.equal(broken.output, '好了');
  assert.equal(memberReport('```agentdesk-report\n{"result":"maybe"}\n```').report, null);
});

test('0.8.19: the rework order the person reads is Chinese, with ~ paths and no useless line numbers', () => {
  const text = reworkBriefText(1, { summary: '只释放 41 MiB', findings: [
    { severity: 'major', file: '/Users/someone/Library/Caches/x', line: 1, issue: '不够 1 GB', suggestion: '再扫一遍' },
    { severity: 'minor', file: '/home/someone/app.js', line: 42, issue: '没清 npm 缓存' }] });
  assert.match(text, /^第 1 轮验收没通过，组长要求返工。/);
  assert.match(text, /- 【重要】 `~\/Library\/Caches\/x`\n  问题：不够 1 GB\n  建议：再扫一遍/);
  assert.match(text, /- 【次要】 `~\/app.js` 第 42 行/);
  assert.doesNotMatch(text, /someone/);
});
