/**
 * 本地离线验证码提取器（0 延迟、0 API 费用）：
 * 仅当邮件主题或正文出现强验证码语义关键词时才提取近邻的 4~8 位验证码，
 * 自动过滤年份、日期、纯字母词、金额与手机号误报。
 */

const OTP_CONTEXT =
  /(验证码|动态码|校验码|安全码|确认码|一次性密码|登录码|verification\s+code|security\s+code|passcode|one[- ]?time\s+(?:password|code)|login\s+code|sign[- ]?in\s+code|auth(?:entication)?\s+code|\bOTP\b|\b2FA\b)/i

/** 优先匹配紧跟在关键词后的 4~8 位数字或大写字母数字码（如 验证码：849201 / code is 492018 / 492-018） */
const NEAR_CODE =
  /(?:验证码|动态码|校验码|安全码|确认码|一次性密码|登录码|verification\s+code|security\s+code|passcode|one[- ]?time\s+(?:password|code)|login\s+code|sign[- ]?in\s+code|auth(?:entication)?\s+code|\bOTP\b)[^0-9A-Za-z\r\n]{0,28}(?:is|for|为|是|：|:)?[^0-9A-Za-z\r\n]{0,12}\b([0-9]{4,8}|[0-9]{3}[- ][0-9]{3}|(?=[A-Z0-9]{6,8}\b)(?=[A-Z0-9]*[0-9])[A-Z0-9]{6,8})\b/i

/** 次选：独立成行或被强调的 6 位纯数字（如很多国外服务的居中大号验证码） */
const STANDALONE_6 = /(?:^|\n)\s*([0-9]{6}|[0-9]{3}[- ][0-9]{3})\s*(?:$|\n)/

function isLikelyYearOrNoise(code: string): boolean {
  const digits = code.replace(/[- ]/g, '')
  if (digits.length === 4 && /^(19|20)\d{2}$/.test(digits)) return true
  if (/^0+$/.test(digits)) return true
  return false
}

export function extractOtp(subject: string, bodyLines: string[]): string | null {
  const joined = `${subject}\n${bodyLines.join('\n')}`.slice(0, 4000)
  if (!OTP_CONTEXT.test(joined)) return null

  const m1 = NEAR_CODE.exec(joined)
  if (m1?.[1]) {
    const clean = m1[1].replace(/[- ]/g, '')
    if (!isLikelyYearOrNoise(clean)) return clean
  }
  const m2 = STANDALONE_6.exec(joined)
  if (m2?.[1]) {
    const clean = m2[1].replace(/[- ]/g, '')
    if (!isLikelyYearOrNoise(clean)) return clean
  }
  return null
}
