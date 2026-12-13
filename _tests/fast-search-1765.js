'use strict';
/**
 * V1.7.65 回归测试：点歌快搜 + 酷我单页集表
 * 只测不依赖外网的纯逻辑；联网探测用 --online 显式开启。
 */
const assert = require('assert');
const K = require('../kwalbum');

let pass = 0;
const ok = (name, cond) => { assert.ok(cond, name); console.log('  ✓ ' + name); pass++; };

// ① 单引号 JSON 解析（真实样本片段）
const sample = "{'aartist':'','songnum':'3374','artist':'曲中人有故事&工作室',"
  + "'info':'听书搜：曲中人\\n&nbsp;第1集','musiclist':[{'id':'446790416',"
  + "'name':'遮天&nbsp;第3325集&nbsp;一个轮回1','duration':'26'}]}";
const d = K.parseKuwo(sample);
ok('单引号 JSON 解析 songnum', d.songnum === '3374');
ok('单引号 JSON 解析 musiclist', Array.isArray(d.musiclist) && d.musiclist.length === 1);
ok('单引号 JSON 内含转义 \\n 不炸', typeof d.info === 'string' && d.info.length > 0);

// ② 集号提取
ok('epOf 标准「第N集」', K.epOf('遮天&nbsp;第3325集&nbsp;一个轮回1') === 3325);
ok('epOf 带 &nbsp;', K.epOf('遮天 第3366集 完结（微信公众号：曲中人有故事）') === 3366);
ok('epOf 花絮行返回 0', K.epOf('遮天动画腾讯视频热播中（听书搜：曲中人工作室）') === 0);
ok('dec 去 HTML 实体与标签', K.dec('遮天&nbsp;第1集&nbsp;<b>x</b>') === '遮天 第1集 x');

// ③ 纯数字 albumId 门禁（非数字必须拒绝，避免把 kw|xxx 打给酷我）
(async () => {
  const bad = await K.page('遮天', 1, 50);
  ok('非数字 albumId → page 拒绝', bad.ok === false && bad.reason === 'bad-args');
  const bad2 = await K.logicPage('abl:123', 1, 50);
  ok('本地书 abl: 前缀 → logicPage 拒绝', bad2.ok === false && bad2.reason === 'bad-album');
  const bad3 = await K.probe('凡人修仙传');
  ok('非数字 albumId → probe 拒绝', bad3 === null);

  if (process.argv.indexOf('--online') >= 0) {
    // ④ 联网：遮天 53327518（3374 集，倒序）
    const meta = await K.probe('53327518');
    ok('rn=1 探针拿到精确总集数', meta && meta.total === 3374);
    for (const [pg, sz, lo, hi, more] of [
      [1, 50, 1, 50, true], [2, 50, 51, 100, true],
      [20, 50, 951, 1000, true], [68, 50, 3351, 3366, false],
    ]) {
      const r = await K.logicPage('53327518', pg, sz);
      ok('逻辑页 ' + pg + ' 集号范围 ' + lo + '~' + hi,
        r.ok && r.list.length && r.list[0].ep === lo
        && r.list[r.list.length - 1].ep === hi && r.hasMore === more);
    }
    const ep = await K.page('53327518', 3325, 50);
    ok('按 ep 定位单页覆盖目标集号', ep.ok && ep.list.some(x => x.ep === 3325));
  }

  console.log('\n✅ ' + pass + ' 项通过');
})().catch(e => { console.error('❌ ' + e.message); process.exit(1); });
