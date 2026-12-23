import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'

// 右下角的新邮件卡片是单独的小窗口，共用同一份页面
const notice = location.hash === '#notice'
document.documentElement.classList.toggle('notice', notice)

void (notice ? import('./components/Notice') : import('./App')).then(({ default: Root }) =>
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <Root />
    </StrictMode>,
  ),
)
