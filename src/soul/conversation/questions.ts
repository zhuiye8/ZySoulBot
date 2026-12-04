// 估计一句话是否在向对方发问，供回合节奏和离线评测共用。直接引语里的问号不代表说话者在提问。
export function invitesAnswer(reply: string): boolean {
  const text = reply.replace(/「[^」]*」|“[^”]*”|‘[^’]*’|"[^"]*"/g, '').trim()
  if (/[?？]/.test(text)) return true
  return text.split(/[。！!，,；;\n]+/).some((part) => {
    const clause = part.trim().replace(/[~～…]+$/, '')
    if (clause.endsWith('吗') || /^(?:那|那么)?你呢$/.test(clause)) return true
    if (/^(我(?:也)?(?:不知|不懂|好奇)|不知道|我在想|我记得|我想起|我想知道|原来|难怪)/.test(clause)) return false
    if (/(?:都|也)(?:行|好|成|可以|无妨|没关系)/.test(clause)) return false
    return /(?:是不是|要不要|想不想|有没有|能不能|你.*(?:怎么|怎样|哪[里儿个一]|什么|还是)|^是.*什么)/.test(clause)
  })
}
