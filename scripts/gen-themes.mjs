// 生成 src/themes.json：每套配色只写几个主色，其余按对比度要求推出来。
// 改了颜色后运行 node scripts/gen-themes.mjs
import { writeFileSync } from 'node:fs'

const rgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16))
const hex = (c) => '#' + c.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')
/** 在 a 里掺入比例为 t 的 b */
const mix = (a, b, t) => hex(rgb(a).map((v, i) => v + (rgb(b)[i] - v) * t))
const lum = (h) => {
  const [r, g, b] = rgb(h).map((v) => ((v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
export const ratio = (a, b) => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05)
/** 往黑或白靠，直到和所有背景的对比度达标 */
function ensure(color, bgs, min) {
  const to = lum(bgs[0]) > 0.35 ? '#000000' : '#ffffff'
  for (let t = 0; t <= 1; t += 0.02) {
    const c = mix(color, to, t)
    if (bgs.every((bg) => ratio(c, bg) >= min)) return c
  }
  return to
}
const on = (bg) => (ratio('#ffffff', bg) >= ratio('#17120a', bg) ? '#ffffff' : '#17120a')

// id, 名称, 浅色[外框, 侧栏文字, 选中底色, 主色, 未读点], 深色[外框, 面板, 选中底色, 主色], 附加
const rows = [
  ['ink', '墨与黄', ['#e7e7e6', '#1d1d1f', '#fdf0cf', '#1d1d1f', '#eda20c'], ['#161617', '#212123', '#40351c', '#f5b935'], { link: '#7d5200' }],
  ['glacier', '冰川蓝', ['#dfe7ee', '#1c2a37', '#dcebfa', '#0d5bb8', '#0d5bb8'], ['#111a23', '#1a2530', '#213c58', '#86bdf7']],
  ['coral', '深海珊瑚', ['#12323f', '#e4eff2', '#d9ecef', '#ff8a65', '#e9592c'], ['#0c1f27', '#152c35', '#1f4b59', '#ff9875'], { accent: '#0c6478', link: '#0c6478', darkLink: '#83cfe0' }],
  ['pine', '松林绿', ['#dde8df', '#1a2b20', '#d8eedd', '#17663c', '#1f8a50'], ['#111a14', '#19251d', '#22452f', '#83d6a2']],
  ['graphite', '石墨', ['#2b2d31', '#ececee', '#e8e9eb', '#2b2d31', '#55585f'], ['#101113', '#1c1d20', '#36383d', '#d5d7db']],
  ['tomato', '番茄', ['#f0e4e2', '#33201d', '#fbe0db', '#b83222', '#d2402d'], ['#1d1312', '#291b19', '#55271f', '#ff9583']],
  ['berry', '莓果', ['#efe2e9', '#331c29', '#f8dcea', '#a32063', '#c42c7a'], ['#1c1218', '#281a22', '#512440', '#f79ac6']],
  ['iris', '鸢尾紫', ['#e6e3f0', '#26213a', '#e6defa', '#5a3fb0', '#6f51cc'], ['#151320', '#1f1c2d', '#3a3160', '#b9a5f7']],
  ['celadon', '青瓷', ['#dbe9e8', '#17302f', '#d2eeeb', '#0b6b68', '#0f8783'], ['#0f1b1b', '#172727', '#1d4846', '#76d3cd']],
  ['night', '夜航', ['#1b2440', '#e3e8f7', '#e0e7fb', '#2f4fb5', '#3f66e0'], ['#0e1322', '#182036', '#2a3b6b', '#9db6ff']],
  ['coffee', '咖啡', ['#3a2b23', '#f3e9e2', '#f1e3d8', '#7a4a2c', '#a8623a'], ['#17110e', '#241b17', '#4a3426', '#e3ab85']],
  ['olive', '橄榄', ['#e6e8d8', '#2a2d18', '#e9edc9', '#596114', '#7a861c'], ['#171910', '#222518', '#414720', '#ccd96f']],
]

function tokens({ bg, panel, sel, primary, accent, unread, sideText, link }) {
  const dark = lum(panel) < 0.2
  const sideDark = lum(bg) < 0.2
  const text = dark ? mix('#eceef0', primary, 0.05) : mix('#17181a', primary, 0.12)
  const hover = mix(panel, text, 0.05)
  const surfaces = [panel, sel, hover]
  const sideActive = !sideDark ? '#ffffff' : mix(bg, sideText, 0.14)
  const sideBgs = [bg, sideActive]
  return {
    bg,
    panel,
    border: mix(panel, text, 0.11),
    text,
    muted: ensure(mix(text, panel, 0.36), surfaces, 4.5),
    accent: ensure(accent, surfaces, 4.5),
    link: ensure(link, surfaces, 4.5),
    primary,
    'on-primary': on(primary),
    'accent-soft': sel,
    hover,
    unread: ensure(unread, [panel, sel], 3),
    avatar: mix(panel, primary, 0.14),
    'avatar-ink': text,
    'side-text': ensure(sideText, sideBgs, 4.5),
    'side-muted': ensure(mix(sideText, bg, 0.3), sideBgs, 4.5),
    'side-active': sideActive,
    'side-count': ensure(unread, sideBgs, 4.5),
    'side-mode': sideDark ? 'dark' : 'light',
    danger: ensure(dark ? '#ff7a7f' : '#c62a2f', surfaces, 4.5),
  }
}

const themes = rows.map(([id, name, l, d, x = {}]) => {
  const [bg, sideText, sel, primary, unread] = l
  const [dbg, dpanel, dsel, dprimary] = d
  return {
    id,
    name,
    light: tokens({ bg, panel: '#ffffff', sel, primary, accent: x.accent ?? primary, unread, sideText, link: x.link ?? x.accent ?? primary }),
    dark: tokens({ bg: dbg, panel: dpanel, sel: dsel, primary: dprimary, accent: dprimary, unread: dprimary, sideText: '#dfe3e6', link: x.darkLink ?? dprimary }),
  }
})

writeFileSync(new URL('../src/themes.json', import.meta.url), JSON.stringify(themes, null, 1) + '\n')

// 检查：每套浅色和深色里，文字与按钮都要看得清
const pairs = [
  ['text', 'panel', 7], ['text', 'accent-soft', 7], ['muted', 'panel', 4.5], ['muted', 'accent-soft', 4.5], ['muted', 'hover', 4.5],
  ['accent', 'panel', 4.5], ['link', 'panel', 4.5], ['on-primary', 'primary', 4.5], ['danger', 'panel', 4.5],
  ['side-text', 'bg', 4.5], ['side-muted', 'bg', 4.5], ['side-text', 'side-active', 4.5], ['side-count', 'bg', 4.5], ['unread', 'panel', 3],
]
const bad = themes.flatMap((t) =>
  ['light', 'dark'].flatMap((m) =>
    pairs.filter(([a, b, min]) => ratio(t[m][a], t[m][b]) < min).map(([a, b, min]) => `${t.name} ${m} ${a}/${b} ${ratio(t[m][a], t[m][b]).toFixed(2)} < ${min}`),
  ),
)
console.log(bad.length ? bad.join('\n') : `${themes.length} 套配色 × 深浅两版，对比度全部达标`)
process.exitCode = bad.length ? 1 : 0
