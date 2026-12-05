// local-date.mjs — 本地日历日工具（BACKLOG #58）
// 职责单一、无副作用、可直接单测：kit 里写给人看的「日历日」统一取本地时区的日历日——
// 文档 frontmatter 的「日期」、报告的文件名与抬头、视图的「今天」、某一时刻对应的日期。
// 此前各脚本用 new Date().toISOString().slice(0, 10) 取值，那是 UTC 的日历日：东八区 0–8 点
// 比本地早一天，与按本地日期命名的文档（workflow/plans/YYYY-MM-DD-<主题>.md）差一天。
// 口径：台账里的时间戳（ISO，UTC）不变，只有「日历日」取本地。
// 独立成模块（无子命令入口）：十余处调用共用单源，避免逐个脚本内联同一逻辑。

// 某一时刻在本地时区的日历日 → 'YYYY-MM-DD'。value 接受 Date 或可被 Date 解析的值（含毫秒数）；
// 缺省取当前时刻。
export function localDateOf(value = new Date()) {
  const d = value instanceof Date ? value : new Date(value);
  const pad = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
}

// 某一时刻在本地时区的日历月 → 'YYYY-MM'（复用 localDateOf，分桶与分片命名共用单源）。
export function localMonthOf(value = new Date()) {
  return localDateOf(value).slice(0, 7);
}

// 本地日历日的今天。
export function localToday() {
  return localDateOf(new Date());
}

// 文件名开头的日期 'YYYY-MM-DD'：按日期命名的文档以它为文档日期的兜底权威；没有则返回 null。
// 传入可带目录（/ 或 \ 分隔）与 .md 扩展名的路径。
export function dateFromFilename(file) {
  const base = String(file ?? '').replace(/\\/g, '/').split('/').pop().replace(/\.md$/i, '');
  const m = /^(\d{4}-\d{2}-\d{2})(?:-|$)/.exec(base);
  return m ? m[1] : null;
}
