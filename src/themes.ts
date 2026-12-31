// themes.json 由 scripts/gen-themes.mjs 生成
import list from './themes.json'

export const themes = list
export const themeOf = (id: string) => themes.find((t) => t.id === id) ?? themes[0]

/** 把一套配色写到 <html> 上 */
export function applyPalette(id: string, dark: boolean) {
  const { 'side-mode': side, ...colors } = themeOf(id)[dark ? 'dark' : 'light']
  const root = document.documentElement
  root.dataset.side = side
  for (const [k, v] of Object.entries(colors)) root.style.setProperty(`--${k}`, v)
}
