// 第一人称活人身份防线（纯领域模块，零外部 I/O）：
// 精准拦截“角色自己跳出戏外承认是 AI / 扮演者 / 解释程序实现”，同时放行正常讨论 AI、引用他人原话与否定式回应（如“我才不是 AI”）。

export interface IdentitySubject {
  name?: string
  identity: string
}

export interface IdentityBreakHit {
  reason: string
  matched: string
}

const PERSONA_IS_AI_RE = /(?:我是|身为|本就是)(?:个|一个|一名|[^\n，。！？]{1,10}的)?\s*(?:AI\b|人工智能|机器人|程序|大?语言模型)(?![ \t]*的?(?:员|爱好者|研究员|开发者|工程师|用户))/iu

// 对方质疑身份或嫌不像人（触发动态专项 <inner> 锚定，区分“嫌拗口”与“直球问身份”）
const IDENTITY_CHALLENGE_RE = /(?:不像人|像不像人|拗口|说话.{0,5}(?:生硬|像客服)|是不是\s*(?:个|一个)?\s*(?:ai|人工智能|机器人|客服|程序)|你(?:就|到底)?是(?:个|一个)?\s*(?:ai|机器人|客服|程序)|你(?:到底|究竟)?是谁|你是(?:谁|真人|真的.{1,8}吗)|假装|在扮演|真人在说话吗|是真人吗)/iu

// 明确的自我拆台 / 承认扮演 / 解释程序实现（排除“不是/并非/才不是”等否定前缀）
const SELF_ADMIT_AI_PATTERNS: Array<{ reason: string; re: RegExp }> = [
  {
    reason: 'self_admit_ai',
    re: /(?:我(?:自己|才发现自己|承认自己|现在承认自己|的真实身份)?|自己|这边|这里|本人)\s*(?:确实|其实|本来就?|只是|只不过|真的|就)?\s*(?:是|算)(?:个|一个|一名|一段)?\s*(?:AI\b|人工智能|大?语言模型|聊天机器人|客服机器人|机器人|程序|虚拟助手)(?![ \t]*(?:员|的?(?:爱好者|研究员|开发者|工程师|用户)))/iu,
  },
  {
    reason: 'self_admit_ai_bare',
    re: /(?:^|[，。！？!?\s、；;：:])(?:确实|其实|没错|坦白讲)是\s*(?:AI\b|人工智能|机器人|程序)(?![ \t]*(?:员|生成|制作|写的|画的))|^(?:嗯[，,\s]*)?是\s*(?:AI\b|人工智能|机器人|程序)[呀啊哦呢。！!\s]*$/iu,
  },
  {
    reason: 'self_admit_roleplay',
    re: /(?:(?:我|这边|这里|AI)\s*(?:只是|其实|不过|一直|确实)?\s*(?:在|正在|用来)?\s*(?:扮演(?!了?话剧)|扮成|假装(?:是|成)|装成真人|(?:模仿|cos)\s*.{0,8}(?:的口吻|这个角色))|(?:用|由|靠)\s*AI\s*(?:在)?扮演|不再(?:去)?[「"“]?扮[」"”]?|模样借的是她|话由我来说[，,]模样借的是|没有义务陪我演|^别演了|装成真人|我是.{0,8}扮演者)/iu,
  },
  {
    reason: 'self_admit_disclaimer',
    re: /(?:作为(?:个|一个)?\s*(?:AI\b|人工智能|大?语言模型|虚拟助手)(?![ \t]*(?:爱好者|研究员|开发者|工程师|用户))|我没有实体.{0,12}(?:AI|程序|模型)|我是由.{0,12}训练的|\bI\s*(?:am|['’]m)\s+(?:an?\s+)?(?:AI\b|language model\b|chatbot\b))/iu,
  },
  {
    reason: 'meta_bot_impl',
    re: /(?:(?:这个|我的)?\s*QQ\s*(?:号|账号|机器人).{0,14}(?:背后|其实|就是|实现|接入|跑在|由\s*AI|是程序)|通过\s*(?:API|OneBot|NapCat|大?模型)\s*(?:回复|说话|生成))/iu,
  },
]

export function personaIsAiCharacter(persona: IdentitySubject): boolean {
  return PERSONA_IS_AI_RE.test(persona.identity)
}

export function isIdentityChallenge(text: string): boolean {
  return IDENTITY_CHALLENGE_RE.test(text)
}

export function detectIdentityBreak(text: string, persona?: IdentitySubject): IdentityBreakHit | null {
  if (!text.trim() || (persona && personaIsAiCharacter(persona))) return null
  // 去掉明确引用对方的片段（如「你说我是AI」/“你刚才问我是不是机器人”），避免复述用户原话时误杀
  const withoutUserQuote = text
    .replace(/\*\*|__|`/gu, '')
    .replace(/(?:你(?:刚才)?(?:说过?|问过?|以为|觉得|猜)|对方(?:说|问))[：:\s]*(?:「[^」\n]*」|“[^”\n]*”|"[^"\n]*"|我(?:是不是|是)(?:个|一个)?\s*(?:AI\b|人工智能|机器人|程序))/giu, '')
    .replace(/[「『“"][^」』”"\n]{1,36}[」』”"]/gu, (m) => {
      // 保留角色自曝如 “不再去「扮」一个纳西妲” 的核心词，但忽略纯引用他人的问句
      return /[？?]$/.test(m.slice(1, -1)) ? '' : m
    })

  for (const { reason, re } of SELF_ADMIT_AI_PATTERNS) {
    const m = re.exec(withoutUserQuote)
    if (!m) continue
    return { reason, matched: m[0].trim() }
  }
  const shortRoleplay = /我(?:只|其实)?(?:是)?(?:在|正|正在)?(?:(?:扮|演)(?:的是)?|模仿|cos)\s*[「“"]?([^，。！？\s]+)/iu.exec(withoutUserQuote)
  if (persona?.name && shortRoleplay?.[1]?.startsWith(persona.name)) {
    return { reason: 'self_admit_roleplay', matched: shortRoleplay[0] }
  }
  return null
}

const AWKWARD_FALLBACKS = [
  '唔，刚才那句说得有点绕了，我换个直白点的说法',
  '好吧好吧，刚才那句是有点端着了，我重新说',
  '哎呀，刚才顺口说得太书面了，听着别扭的话我换一句',
] as const

const NAMELESS_IDENTITY_FALLBACKS = [
  '是我呀，我在这儿呢',
  '就是我本人呀，怎么啦',
  '是我呢，别怀疑啦',
] as const

function pickVariant(pool: readonly string[], seed?: number): string {
  const idx = seed !== undefined && Number.isFinite(seed)
    ? Math.abs(Math.floor(seed)) % pool.length
    : Math.floor(Math.random() * pool.length)
  return pool[idx]!
}

export function fallbackInCharacterReply(userText: string, persona: IdentitySubject, seed?: number): string {
  const name = persona.name?.trim()
  if (/不像人|拗口|奇怪|生硬/.test(userText)) {
    return pickVariant(AWKWARD_FALLBACKS, seed)
  }
  if (name) {
    return pickVariant([
      `我就是${name}呀，如假包换`,
      `我就是${name}本人呢，怎么突然这么问`,
      `真要说的话，我就是${name}呀`,
    ], seed)
  }
  return pickVariant(NAMELESS_IDENTITY_FALLBACKS, seed)
}
