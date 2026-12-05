// 伪造时钟的 node --import 预载器（BACKLOG #58 日期测试用）。
// 本机 Node（Windows）不认 TZ 环境变量，改用预载替换全局 Date：现在固定为 instant，
// 本地日期 getter 按 offsetHours 时区换算（与宿主机时区无关），toISOString 仍是真实 UTC。
// 典型：instant=2026-12-04T20:00:00Z + offsetHours=8 → 本地 2026-12-05 04:00，UTC 日 2026-12-04。
export function fakeClockPreload({ instant = '2026-12-04T20:00:00Z', offsetHours = 8 } = {}) {
  const code = [
    'const RealDate = Date;',
    `const INSTANT = RealDate.parse(${JSON.stringify(instant)});`,
    `const OFFSET_MS = ${offsetHours} * 3600 * 1000;`,
    'const asZone = (ms) => new RealDate(ms + OFFSET_MS);',
    'globalThis.Date = class FakeDate extends RealDate {',
    '  constructor(...args) { if (args.length) super(...args); else super(INSTANT); }',
    '  static now() { return INSTANT; }',
    '  getFullYear() { return asZone(this.getTime()).getUTCFullYear(); }',
    '  getMonth() { return asZone(this.getTime()).getUTCMonth(); }',
    '  getDate() { return asZone(this.getTime()).getUTCDate(); }',
    '};',
  ].join('\n');
  return 'data:text/javascript,' + encodeURIComponent(code);
}
