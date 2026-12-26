/** 配色名单。颜色本身在 index.css 开头，每套只有明度、彩度、色相三个数 */
export interface Palette {
  id: string
  name: string
  dark: boolean
  /** 设置里的小圆样 */
  swatch: string
}

export const palettes: Palette[] = [
  { id: 'bai', name: '白瓷', dark: false, swatch: 'linear-gradient(145deg,#fbfcfd,#cdd3dd)' },
  { id: 'tian', name: '天青', dark: false, swatch: 'linear-gradient(145deg,#eaf5f6,#a9c8cc)' },
  { id: 'xing', name: '杏仁', dark: false, swatch: 'linear-gradient(145deg,#fbf7f0,#d9cdbb)' },
  { id: 'ou', name: '藕粉', dark: false, swatch: 'linear-gradient(145deg,#fbf3f3,#dcc5c8)' },
  { id: 'mo', name: '墨', dark: true, swatch: 'linear-gradient(145deg,#4a4e56,#1c1e22)' },
  { id: 'ji', name: '霁蓝', dark: true, swatch: 'linear-gradient(145deg,#4a72ae,#1a3462)' },
]

/** 认不出的 id（比如旧版本的配色）回到这一组里的第一套 */
export const paletteId = (id: string, dark: boolean) =>
  (palettes.find((p) => p.id === id && p.dark === dark) ?? palettes.find((p) => p.dark === dark)!).id
