'use strict';
/**
 * llm-skills.test.js — 技能记忆库：检索打分、提示渲染、步骤提取、关键词猜测
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DEFAULT_SKILLS, searchSkills, renderSkillHints, extractSteps, guessKeywords, keywordsOf } = require('../llm-skills.js');

test('DEFAULT_SKILLS 结构完整', () => {
  assert.ok(Array.isArray(DEFAULT_SKILLS) && DEFAULT_SKILLS.length >= 3);
  for (const s of DEFAULT_SKILLS) {
    assert.ok(s.id && s.name && s.description, '必备字段');
    assert.ok(Array.isArray(s.steps) && s.steps.length, '有步骤');
    assert.ok(keywordsOf(s).length, '有关键词');
  }
});

test('searchSkills：关键词命中并排序', () => {
  const list = DEFAULT_SKILLS.map((s) => ({ ...s, use_count: 0, success_count: 0 }));
  const hits = searchSkills(list, '帮我看看服务器的磁盘占用情况，需要清理空间', 3);
  assert.ok(hits.length >= 1, '至少命中一个技能');
  assert.equal(hits[0].skill.id, 'skill_disk_check', '磁盘技能优先命中');
});

test('searchSkills：离线场景命中离线技能', () => {
  const list = DEFAULT_SKILLS.map((s) => ({ ...s, use_count: 0, success_count: 0 }));
  const hits = searchSkills(list, '哪台服务器离线了', 3);
  assert.ok(hits.some((h) => h.skill.id === 'skill_offline_server'));
});

test('searchSkills：无关问题不命中', () => {
  const list = DEFAULT_SKILLS.map((s) => ({ ...s, use_count: 0, success_count: 0 }));
  const hits = searchSkills(list, '你好', 3);
  assert.equal(hits.length, 0);
});

test('searchSkills：成功率高的技能排更前', () => {
  const list = [
    { id: 'a', name: 'A', description: '', keywords: '部署,发布', steps: [], use_count: 10, success_count: 10, enabled: true },
    { id: 'b', name: 'B', description: '', keywords: '部署,发布', steps: [], use_count: 10, success_count: 1, enabled: true }
  ];
  const hits = searchSkills(list, '部署发布', 2);
  assert.equal(hits.length, 2);
  assert.equal(hits[0].skill.id, 'a', '高成功率技能优先');
});

test('searchSkills：停用的技能不参与匹配', () => {
  const list = [{ id: 'a', name: 'A', description: '', keywords: '磁盘', steps: [], use_count: 1, success_count: 1, enabled: false }];
  assert.equal(searchSkills(list, '磁盘占用', 3).length, 0);
});

test('renderSkillHints：包含技能名、步骤与适用性', () => {
  const list = DEFAULT_SKILLS.map((s) => ({ ...s, use_count: 3, success_count: 3 }));
  const hits = searchSkills(list, '磁盘清理', 1);
  const hint = renderSkillHints(hits);
  assert.match(hint, /磁盘占用排查/, '技能名');
  assert.match(hint, /agent_exec/, '步骤工具');
  assert.match(hint, /历史成功率 100%/, '成功率');
});

test('renderSkillHints：无命中时返回空串', () => {
  assert.equal(renderSkillHints([]), '');
});

test('extractSteps：跳过失败步骤与一次性标识参数', () => {
  const steps = [
    { tool: 'call_api', args: { method: 'GET', path: '/api/state' }, result: 'ok' },
    { tool: 'agent_exec', args: { agent_id: 'agent-1', command: 'df -h' }, result: 'ok' },
    { tool: 'agent_exec', args: { command: 'bad' }, error: '失败' }
  ];
  const out = extractSteps(steps);
  assert.equal(out.length, 2, '失败步骤被剔除');
  assert.deepEqual(out[0], { tool: 'call_api', args: { method: 'GET', path: '/api/state' } });
  assert.deepEqual(out[1], { tool: 'agent_exec', args: { command: 'df -h' } }, 'agent_id 被剔除');
});

test('guessKeywords：从中文问题提取运维术语', () => {
  const kw = guessKeywords('帮我清理服务器的磁盘空间');
  assert.ok(kw.length >= 1);
  assert.ok(kw.some((k) => k.includes('磁盘') || k.includes('空间') || k.includes('清理')), `实际: ${kw}`);
});

test('guessKeywords：提取英文术语', () => {
  const kw = guessKeywords('please restart the nginx service');
  assert.ok(kw.includes('nginx') || kw.includes('restart'), `实际: ${kw}`);
});
