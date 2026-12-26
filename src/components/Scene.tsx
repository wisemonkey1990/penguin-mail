import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { useScene, type SceneKind } from '../scene'

/** 从地平线后升起的一层；d 是出场顺序，越大越晚升起、越早沉下 */
function Rise({ d, children }: { d: number; children: ReactNode }) {
  return (
    <g className="rise" style={{ '--d': d } as CSSProperties}>
      {children}
    </g>
  )
}

/** 站着的企鹅，与应用图标同一造型；原点在脚底 */
function Penguin({ x, y, s, delay = 0 }: { x: number; y: number; s: number; delay?: number }) {
  return (
    <g transform={`translate(${x} ${y}) scale(${s}) translate(-32 -61)`}>
      <g className="waddle" style={{ animationDelay: `${delay}ms` }}>
        <ellipse cx="21" cy="59" rx="7" ry="3" fill="#e5a00d" />
        <ellipse cx="43" cy="59" rx="7" ry="3" fill="#e5a00d" />
        <path className="sc-penguin" d="M32 4C19.8 4 12 14.4 12 27c0 4 .8 7.9 2.3 11.4C10.4 41.6 7.5 46 7.5 50c0 3 3 4.500 5.800 3.500C17 57.500 24 60 32 60s15-2.500 18.700-6.500c2.800 1 5.800-.5 5.800-3.500 0-4-2.900-8.400-6.800-11.600C50.200 34.900 52 31 52 27 52 14.400 44.200 4 32 4z" />
        <ellipse cx="32" cy="42" rx="13" ry="16" fill="#fff" />
        <circle cx="25" cy="23" r="3" fill="#fff" />
        <circle cx="39" cy="23" r="3" fill="#fff" />
        <circle cx="25.600" cy="23.400" r="1.500" fill="#111315" />
        <circle cx="38.400" cy="23.400" r="1.500" fill="#111315" />
        <path fill="#e5a00d" d="M32 26l4.600 4-4.600 3.400L27.400 30z" />
      </g>
    </g>
  )
}

/** 趴在冰上滑行的邮差，背上驮着信；朝右 */
function Courier() {
  return (
    <g>
      {/* 身后扬起的雪 */}
      <g fill="#fff" className="puffs">
        <circle cx="-8" cy="-3" r="3" />
        <circle cx="-15" cy="-6" r="2.200" />
        <circle cx="-21" cy="-3" r="1.600" />
      </g>
      <g className="glide">
        <path d="M2-7l-8-4 2 5-3 4z" fill="#e5a00d" />
        <path className="sc-penguin" d="M0-7C4-15 18-18 32-16c5-5 15-4 17 3 1 5-3 8-8 8C34-1 10 0 3-2 0-3-1-5 0-7z" />
        <path d="M5-3C14 0 32-1 40-6c3-2 6-2 7-5 2 4-1 6-6 6C34-1 12 1 5-3z" fill="#fff" />
        <circle cx="43" cy="-13" r="1.700" fill="#fff" />
        <circle cx="43.500" cy="-13" r=".9" fill="#111315" />
        <path d="M48.500-13.500l7 2.300-7 2z" fill="#e5a00d" />
        <path className="sc-penguin" d="M18-9c5 0 11 3 13 8-6 0-12-2-13-8z" />
        {/* 信 */}
        <g transform="translate(7 -31) rotate(-5)">
          <rect width="23" height="15" rx="1.500" fill="#fffdf7" stroke="#c9bfa8" strokeWidth=".7" />
          <path d="M.6 1l10.900 8L22.400 1" fill="none" stroke="#c9bfa8" strokeWidth=".9" />
          <circle cx="11.500" cy="9" r="2.300" fill="#d9363e" />
        </g>
      </g>
    </g>
  )
}

const gull = 'M0 0c2-3 5-3 6 0 1-3 4-3 6 0-2-1.500-4-1.500-6 .8C4-1.500 2-1.500 0 0z'

/** 南极营地。颜色由 index.css 里的 --sc-* 决定，跟随明暗主题 */
function Camp({ courier, run }: { courier?: SceneKind; run?: number }) {
  const id = useId()
  const u = (n: string) => `url(#${id}${n})`
  return (
    <svg viewBox="0 0 360 150" preserveAspectRatio="xMaxYMax slice" className="h-full w-full" aria-hidden="true">
      <defs>
        <linearGradient id={`${id}far`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="var(--sc-far)" />
          <stop offset="1" stopColor="var(--sc-haze)" />
        </linearGradient>
        <linearGradient id={`${id}lit`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="var(--sc-lit)" />
          <stop offset="1" stopColor="var(--sc-haze)" />
        </linearGradient>
        <linearGradient id={`${id}shade`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="var(--sc-shade)" />
          <stop offset="1" stopColor="var(--sc-far)" />
        </linearGradient>
        <linearGradient id={`${id}aurora`} x1="0" y1="0" x2="1" y2="0">
          <stop offset="0" stopColor="#3fe0a5" stopOpacity="0" />
          <stop offset=".4" stopColor="#3fe0a5" stopOpacity=".55" />
          <stop offset=".75" stopColor="#7a8bff" stopOpacity=".5" />
          <stop offset="1" stopColor="#b46bff" stopOpacity="0" />
        </linearGradient>
        <radialGradient id={`${id}glow`}>
          <stop offset="0" stopColor="var(--sc-orb)" stopOpacity=".5" />
          <stop offset="1" stopColor="var(--sc-orb)" stopOpacity="0" />
        </radialGradient>
        <filter id={`${id}soft`} x="-20%" y="-60%" width="140%" height="220%">
          <feGaussianBlur stdDeviation="3" />
        </filter>
        <clipPath id={`${id}horizon`}>
          <rect y="-40" width="360" height="181" />
        </clipPath>
      </defs>

      <g clipPath={u('horizon')}>
        {/* 极光和星星只在夜里 */}
        <g className="sc-night sky">
          <g filter={u('soft')} fill="none" stroke={u('aurora')} strokeLinecap="round">
            <path className="aurora" d="M120 48c50-34 96 16 150-10s70-10 90-18" strokeWidth="15" />
            <path className="aurora late" d="M150 66c44-22 90 12 130-8s56-6 80-14" strokeWidth="8" />
          </g>
          {[[172, 22, 1], [206, 12, 0.7], [232, 30, 0.8], [262, 10, 1.1], [336, 16, 0.8], [350, 44, 0.7], [142, 40, 0.7]].map(([x, y, r], i) => (
            <circle key={i} className="twinkle" style={{ animationDelay: `${i * 210}ms` }} cx={x} cy={y} r={r} fill="#fff" />
          ))}
        </g>
        <Rise d={3}>
          <circle cx="222" cy="58" r="30" fill={u('glow')} />
          <circle cx="222" cy="58" r="11" fill="var(--sc-orb)" />
          <path className="sc-night" d="M218 49a10 10 0 1 0 12 15 11 11 0 0 1-12-15z" fill="#fff" opacity=".35" />
        </Rise>

        {/* 远山 */}
        <Rise d={0}>
          <path d="M96 141l34-30 14 9 30-32 22 22 20-13 28 24 24-30 34 26 26-20 40 44z" fill={u('far')} />
        </Rise>
        {/* 主峰：亮面、暗面、雪线 */}
        <Rise d={1}>
          <path d="M214 141l52-60 12-20 18-24 13 17 9 22 48 65z" fill={u('lit')} />
          <path d="M296 37l13 17 9 22 48 65H300l-8-34 9-22-8-20z" fill={u('shade')} />
          <path d="M278 61l18-24 13 17 6 16-8-3-5 9-7-11-6 8-5-9-9 6z" fill="var(--sc-snow)" />
          <path d="M296 37l13 17 6 16-8-3-5 9-7-11-2-10z" fill="var(--sc-snow-shade)" />
          <path d="M262 141l14-30 8 12 6-9" fill="none" stroke="var(--sc-snow)" strokeWidth="1.200" opacity=".5" />
        </Rise>
        {/* 冰屋 */}
        <Rise d={4}>
          <path d="M252 141c0-21 14-34 33-34s33 13 33 34z" fill="var(--sc-ice)" />
          <path d="M285 107c19 0 33 13 33 34h-14c0-18-7-30-19-34z" fill="var(--sc-ice-shade)" />
          <path d="M254 131h61M257.500 121h54.500M266 113h38M270 107.500v5.500M285 107v6M300 110v3M262 113.500v7.500M278 113v8M294 113v8M308 115v6M258 121v10M270 121v10M301 121v10M313 122v9M306 131v10M257 131v10" fill="none" stroke="var(--sc-seam)" strokeWidth=".8" />
          <path d="M268 141v-9c0-7 5-11 11-11s11 4 11 11v9z" fill="var(--sc-ice)" stroke="var(--sc-seam)" strokeWidth=".8" />
          <path d="M272 141v-8c0-5 3-8 7-8s7 3 7 8v8z" fill="var(--sc-door)" />
        </Rise>
        {/* 邮筒：小旗在升起后立起来 */}
        <Rise d={5}>
          <path d="M233 141v-15h3v15z" fill="var(--sc-post)" />
          <path d="M224 127v-8c0-4 3-6 6-6h12c3 0 6 2 6 6v8z" fill="#d9363e" />
          <path d="M224 127v-8c0-4 3-6 6-6s6 2 6 6v8z" fill="#b3262e" />
          <path d="M227 119.500h6" stroke="#fff" strokeWidth="1.200" strokeLinecap="round" opacity=".85" />
          <path className="flag" d="M243 122v-13h6v4h-4.500v9z" fill="#e5a00d" />
        </Rise>
        <Rise d={6}>
          <Penguin x={205} y={141} s={0.44} />
        </Rise>
        <Rise d={7}>
          <Penguin x={189} y={141} s={0.29} delay={160} />
        </Rise>

        {/* 海鸥 */}
        <g className="gulls" fill="var(--sc-bird)">
          <path d={gull} transform="translate(150 46)" />
          <path d={gull} transform="translate(166 36) scale(.8)" />
          <path d={gull} transform="translate(178 50) scale(.65)" />
        </g>
        {/* 飘雪 */}
        <g fill="var(--sc-flake)">
          {[130, 158, 190, 214, 246, 276, 308, 340].map((x, i) => (
            <circle key={x} className="flake" cx={x} cy="0" r={i % 3 ? 1.1 : 1.6} style={{ animationDelay: `${-i * 530}ms`, animationDuration: `${3200 + (i % 4) * 600}ms` }} />
          ))}
        </g>
        {courier && courier !== 'theme' && (
          <g key={run} className={courier === 'send' ? 'courier' : 'courier back'}>
            <g transform={courier === 'send' ? 'translate(0 141)' : 'translate(0 141) scale(-1 1)'}>
              <Courier />
            </g>
          </g>
        )}
      </g>

      {/* 冰面 */}
      <g className="ground">
        <rect y="140" width="360" height="10" fill="var(--sc-ground)" />
        <rect y="140" width="360" height="1.500" fill="var(--sc-ground-edge)" />
        <path d="M30 145h26M84 147h12M140 145.500h34M210 147h18M262 145h40M324 147h16" stroke="var(--sc-ground-edge)" strokeWidth="1" strokeLinecap="round" />
      </g>
    </svg>
  )
}

/** 导航栏底部的场景层：在文字后面，不挡点击 */
export function SidebarScene() {
  const { kind, run, mounted, shown } = useScene()
  const el = useRef<HTMLDivElement>(null)
  // 按导航栏内容和底部按钮之间的空位决定大小；实在放不下就压在文字后面并调淡
  const [room, setRoom] = useState(150)
  useLayoutEffect(() => {
    const box = el.current?.getBoundingClientRect()
    const last = el.current?.parentElement?.querySelector('.side-scroll > :last-child')?.getBoundingClientRect()
    if (box && last) setRoom(box.bottom - last.bottom - 4)
  }, [mounted, run])
  if (!mounted) return null
  const crowded = room < 90
  return (
    <div
      ref={el}
      data-kind={kind}
      style={{ height: crowded ? 120 : Math.min(150, room) }}
      className={`scene scene-side pointer-events-none absolute inset-x-0 bottom-[46px] ${shown ? 'shown' : ''} ${crowded ? 'opacity-35' : ''}`}
    >
      <Camp courier={kind} run={run} />
    </div>
  )
}

/** 列表为空时的插画：升起后一直停留 */
export function EmptyScene() {
  const [shown, setShown] = useState(false)
  useEffect(() => {
    const t = setTimeout(() => setShown(true), 30)
    return () => clearTimeout(t)
  }, [])
  return (
    <div className={`scene scene-empty mx-auto h-[130px] w-[230px] max-w-full overflow-hidden rounded-2xl ${shown ? 'shown' : ''}`}>
      <Camp />
    </div>
  )
}
