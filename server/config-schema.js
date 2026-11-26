/**
 * 配置的「唯一真源」——默认值 + 字段 schema。
 *
 * 设计要点：
 *  1. DEFAULT_CONFIG 是唯一真源，config/config.json 只是它的物化视图（首次启动生成）。
 *  2. FIELD_SCHEMA 同时承担三件事：
 *       a) 服务端校验（返回**字段路径级**错误，见 SRS A-REQ-215 / B-REQ-305）
 *       b) 驱动 /settings 页面**通用表单渲染**（不需要为每个字段手写 HTML）
 *       c) 标注 restart 字段 —— 修改后需要重连 OBS / vMix / 重启轮询
 *  3. 字段一旦在此登记，设置页自动出现；新增配置项无需改动前端。
 *
 * 对应需求：G-REQ-101（地址完全配置化）、G-REQ-102（单双机只改配置）、
 *           SRS §4.10 / §5.15 / §6.12。
 */

/** @typedef {'string'|'password'|'number'|'port'|'ms'|'boolean'|'select'|'textarea'|'json'|'url'|'color'|'list'} FieldType */

// ─────────────────────────────────────────────────────────────
// 默认配置（照抄 SRS §4.10 / §5.15 / §6.12，并补充 server 节；监看链路已改为 OBS 输出，无 monitor 节）
// ─────────────────────────────────────────────────────────────
export const DEFAULT_CONFIG = {
  version: 3,

  server: {
    host: '0.0.0.0',
    overlayPort: 3000,   // SRS §2.1：:3000 (overlay)
    controlPort: 3001,   // SRS §2.1：:3001 (control)
    identity: '',        // 本机标识，写入日志便于双机排查
    adminPasswordHash: '', // 后台登录密码的 scrypt 散列（scrypt:salt:hash），明文永不落盘
    allowPublicOutputs: false, // 是否允许外网访问 OBS 输出（默认禁止，仅内网可访问）
  },

  /**
   * 功能开关 —— **默认全部关闭**。
   *
   * 关闭时不仅隐藏页面入口，服务端也**不会去连接对应设备**：
   * 没有 vMix / OBS 的部署不会每几秒刷一条连接失败日志，也不会误发任何指令。
   * 在设置页勾选后立即生效（无需重启）：打开连接 / 启动轮询，取消则断开并停止轮询。
   *
   *   replay       回放控制器（/replay）与回放轮询 —— 依赖 vmix
   *   vmix         vMix HTTP API 连接、心跳与全部调用
   *   obs          OBS WebSocket 连接与全部请求
   *   transitions  OBS 转场控制（/transitions）与场景覆盖重读 —— 依赖 obs
   */
  features: {
    replay: false,
    vmix: false,
    obs: false,
    transitions: false,
  },

  obs: { host: '127.0.0.1', port: 4455, password: '' },
  vmix: { host: '127.0.0.1', port: 8088 },

  scenes: { live: 'LIVE', replay: 'REPLAY', clean: 'CLEAN' },

  sources: {
    replayNdi: 'vMix 回放',
    gameAudio: '游戏采集',
  },

  /**
   * 比赛模式。
   *
   *   team —— 团队赛：叠加时显示「队伍 + 选手名」（含队伍 Logo）
   *   solo —— 单人赛：只显示选手名，队伍相关槽位留空并被模板 CSS 隐藏
   *
   * 两种模式共用同一套模板，切换开关即可，不需要换模板。
   */
  competition: {
    mode: 'team',
  },

  /**
   * 比赛计分 / 选曲。
   *
   *   pickBaseUrl       手机扫码选曲页的局域网地址（留空 = 用操作员当前访问地址 / 自动探测局域网 IP）
   *   publicPickBaseUrl 公网地址（隧道），填了优先用它
   *   defaultDifficulty 随机选曲时优先使用的难度
   */
  /**
   * 本地游戏音频预览。
   *
   * 只读用户指定的游戏安装目录（包含 data / option 的根目录），按曲目 ID
   * 查找 cueFile 下的 AWB / ACB，解码成短 WAV 供随机选曲与选手选曲展示播放。
   * 缓存写在 <项目>/data/audio-cache，不会修改游戏目录。
   */
  gameAudio: {
    enabled: false,
    gameDir: '',
    previewSeconds: 25,
    useGamePreview: true,
    fallbackStartSec: 0,
    volume: 0.8,
    cacheLimitMB: 512,
  },

  /**
   * 国服曲目列表 / 定数同步（LXNS 公共 API）。
   *
   * 只拉取国服曲目与定数，不写入游戏资源；有变化时先在 /music 待确认。
   */
  cnMusic: {
    autoSync: false,
    intervalHours: 24,
    version: 24000,
    apiBase: 'https://maimai.lxns.net',
    timeoutMs: 20000,
  },

  /**
   * Part 4 线下赛联动总开关。
   *
   * 只有这一个开关：打开后，比赛名称、比分条、解说赛程条一律由 /offline 的当前场次接管；
   * 关闭则全部回到比赛计分（/match）自己的逻辑。其他模块不再暴露各自的开关。
   */
  offline: {
    enabled: false,
    libDay1: '',
    libDay2: '',
  },

  match: {
    pickBaseUrl: '',
    publicPickBaseUrl: '',
    defaultDifficulty: 'master',
    /**
     * 赛程来源：'match' 用比赛计分（/match）的当前局，'offline' 用 Part 4 线下赛（/offline）的当前场次。
     * 解说摄像头底部赛程条、待机画面的比赛名都读这里决定显示谁。
     */
  },

  clip: {
    defaultLookbackMs: 12000,
    minLookbackMs: 1000,
    maxLookbackMs: 45000,            // ⚠️ 须 ≤ 回放会话缓冲容量（R10）
    stepMs: 500,
    presets: [5000, 8000, 12000, 20000, 30000, 45000],
    defaultOutPointMode: 'follow-now', // follow-now | manual | fixed-length
    fixedLengthMs: 8000,
    fineTuneFrames: 10,
    frameRate: 60,
    warnThreshold: 0.8,
    markVariant: 'ReplayMarkInOut',  // ⚠️ 依 R8 结果调整
  },

  replay: {
    channel: 'A',
    eventList: 1,
    speed: 1.0,
    holdFirstFrame: true,

    markDelayMs: 200,
    transitionTimeoutMs: 2500,
    pollIntervalMs: 150,
    stableSamples: 3,

    slowMotionMute: false,
    slowMotionThreshold: 0.95,

    reportProgress: true,
    progressIntervalMs: 500,
    endingThresholdMs: 3000,
    preflightCacheMs: 3000,

    hwHeartbeatMs: 2000,
    vmixTimeoutMs: 4000,
    faultTimeoutMs: 4000,
  },

  transitions: {
    replayEnter: { transitionName: 'REPLAY-IN', durationMs: 600 },
    replayExit:  { transitionName: 'Cut',       durationMs: 0   },
    sceneOverrides: {
      LIVE:   { transitionName: 'Cut', transitionDuration: 0 },
      REPLAY: { transitionName: 'REPLAY-IN', transitionDuration: 600 },
    },
    pollOverrideIntervalMs: 60000,
  },

  logging: { level: 'info', retainDays: 30 },

  render: {
    defaultTarget: 'main',
    canvas: { width: 1920, height: 1080 },
    autoReconnectMs: 1000,
    autoReconnectMaxMs: 10000,
    keepLastFrameOnDisconnect: true,
    preloadImages: true,
  },

  /**
   * OBS 输出配色主题 —— 对所有输出给 OBS 的场景统一换色。
   *
   *   default  —— 经典金（深灰 + 琥珀金，当前默认）
   *   official —— CHUNITHM 官网：青蓝霓虹 + 深海军蓝
   *   xverse   —— CHUNITHM X-VERSE-X：洋红 + 青霓虹
   *
   * 只改品牌色 / 面板描边 / 文字观感，不动选手侧颜色与提示优先级色。
   * 渲染源通过 WS hello / patch 读取（无需登录），改完刷新 OBS 源即可生效。
   */
  theme: {
    scheme: 'default',
    /**
     * 风格：dark = 深色面板 + 浅色字（原样）；light = 半透明白面板 + 深色字。
     *
     * 明亮风格是**皮肤**而不是另一套模板：渲染端按颜色亮度重映射模板 CSS，
     * 19 套叠加模板一次性获得明亮版，之后新增模板也自动跟上。
     * 面板刻意做成 84–94% 不透明，避免叠在机台画面上过亮影响观感。
     */
    style: 'dark',
  },

  /**
   * 直播待机画面（/render/standby）的文字内容。
   *
   * 整屏场景，开播前挂在 OBS 上：赛事名、比赛名称、比赛时间、底部滚动文案。
   * 勾了 followMatch 就直接显示比赛计分当前局的名称，不用两边各改一次。
   */
  standby: {
    eventName: 'CHUNITHM TOURNAMENT',
    matchName: '比赛即将开始',
    matchTime: '',
    note: '欢迎来到现场 · 比赛即将开始 · 请选手就位',
    statusText: 'STANDBY',
    showClock: true,
    showMascot: true,
    followMatch: false,
  },

  templates: {
    builtinDir: './templates/builtin',
    customDir: './templates/custom',
    hotReload: true,
    validateOnLoad: true,
  },

  media: {
    dir: './media',
    maxFileSizeMB: 5,
    allowedTypes: ['png', 'jpg', 'jpeg', 'webp', 'gif'],
    generateThumbnails: true,
    thumbnailWidth: 320,
    derivatives: [
      { name: '1x', width: 480 },
      { name: '2x', width: 960 },
    ],
    scanOnBoot: true,
    watchDir: true,
  },

  entities: { file: './data/entities.json', autoBackup: true },

  animations: {
    defaultIn: 'fadeUp',
    defaultOut: 'fadeDown',
    defaultDurationMs: 400,
  },

  credits: { defaultSpeedPxPerSec: 40, defaultMode: 'loop' },

  // ── 模块 C ──
  cue: {
    // 观众页（floor）已取消 —— 现场大屏直接用 HDMI 输出。频道列表仍可扩展（C-REQ-001）。
    channels: ['director', 'cast'],
    maxVisible: { P0: 1, P1: 1, P2: 2, P3: 5 },
    defaultTtlMs: { P0: null, P1: 8000, P2: 6000, P3: null },
    sound: { enabled: true, volume: 0.7, blockIfLocked: false },
    ack: { required: ['P0'], repeatMs: 5000, maxRepeats: 6 },
    history: { retainHours: 4 },
    templates: {},   // 空 = 使用附录 E 内置话术模板库
  },

  /**
   * 解说页（/cast）的显示模板。
   *
   * /cast 仍是 OBS 浏览器源：默认背景透明，只画提示与比赛信息。
   * cue 输出不再铺满整屏，而是收进 `template` 指定的「提示预览」区域，
   * 这样解说看得到画面，也能同时看到导播提示。
   *
   * background = transparent 时是叠加层；dark / dynamic 时是独立整屏场景，
   * 可直接在浏览器或第二块 HDMI 屏上打开给解说看。
   */
  cast: {
    template: 'panel',        // panel | ticker | minimal | classic
    position: 'bottom',       // bottom | top | left | right（classic 固定居中）
    title: '解说提示',
    cueTitle: '提示预览',
    accent: '#d9a441',
    opacity: 0.9,             // 预览面板背景不透明度 0.35–1
    scale: 1,                 // 提示文字整体缩放 0.7–1.5
    maxCues: 2,               // 预览区最多同时显示几条
    showMatch: true,          // 顶部比赛 / 比分 / 当前曲目条
    showClock: true,
    showBrand: true,
    showAudio: false,         // 是否在解说页显示声音状态
    ackButton: false,         // 普通浏览器里显示「收到」按钮（OBS 源点不了）
    background: 'transparent',// transparent | dark | dynamic

    /**
     * 解说摄像头叠加（/render/castcam）。
     *
     * 这是一张**铺满 1920×1080 的透明 UI**：OBS 里摄像头画面放在最底层，
     * 本页叠在它上面。UI 包含比赛 Logo、图片轮播位、底部赛程提示条。
     * 底部提示条的「正在进行 / 即将进行」直接读比赛计分的 name / upcoming。
     */
    camLogo: '',               // 比赛 Logo 图片地址（/media/... 或 http(s)）
    camLogoWidth: 220,         // Logo 最大宽度（px）
    camLogoPosition: 'top-left', // top-left | top-right
    camEventTitle: '解说机位',   // 没有 Logo 时显示的文字；有 Logo 时作为标题
    camEventSub: 'COMMENTARY',  // 标题下方英文副标题
    camCarouselImages: [],     // 轮播图片地址数组（/media/... 或 http(s)）
    camCarouselWidth: 300,     // 轮播位宽度（px）
    camCarouselPosition: 'top-right', // top-right | top-left | bottom-right | bottom-left
    camCarouselIntervalMs: 6000, // 轮播间隔
    camTickerShow: true,       // 底部赛程提示条
    camTickerPosition: 'bottom', // bottom | top
    camTickerOpacity: 0.88,    // 提示条背景不透明度
    camTickerCurrentLabel: '正在进行',
    camTickerUpcomingLabel: '即将进行',
    camTickerShowUpcoming: true,
    camTickerShowLive: true,
    camAccent: '#d9a441',
  },

  countdown: {
    leadPresetsMs: [60000, 30000, 15000, 10000, 5000, 3000],
    defaultLeadMs: 15000,
    escalation: [
      { atMs: 15000, priority: 'P3', sound: 'none' },
      { atMs: 10000, priority: 'P2', sound: 'none' },
      { atMs: 5000,  priority: 'P1', sound: 'beep' },
      { atMs: 3000,  priority: 'P0', sound: 'triple' },
    ],
    tickAdaptive: true,
    autoExecuteDefault: false,
    allowAutoExecute: false,
  },

  orchestration: { enable: true, preflightOnStart: true, dryRun: false },

  /**
   * 抽奖 / 现场签到。
   *
   *   joinBaseUrl     二维码默认指向的地址（留空 = 用操作员打开控制台的地址）
   *   publicJoinUrl   公网/隧道地址（填了就优先用它，适合 Cloudflare Tunnel / ngrok）
   *   spinMs          抽奖动画时长
   *   relayUrl        可选：轮询第三方中继（在线表单 → 云函数 → 这里），无需公网入站
   *   relayToken      中继请求的 Bearer token（可选）
   *   relayPollMs     轮询间隔
   */
  lottery: {
    joinBaseUrl: '',
    publicJoinUrl: '',
    spinMs: 2800,
    relayUrl: '',
    relayToken: '',
    relayPollMs: 15000,
  },

  /**
   * 监看：不使用媒体服务器。
   *
   * 早先的实现走 MediaMTX（OBS WHIP 推流 → 浏览器 WHEP 拉流）。
   * 现场确定改为：把导播端 / 解说端页面作为 **OBS 浏览器源**，再用
   * OBS 的 **NDI 输出**或 **HDMI** 送到监视器 —— 因此整套 WHIP/WHEP 配置与
   * 服务端截图轮询都已移除，浏览器端不再内嵌任何监看画面。
   */

  integration: {
    replayEndingThresholdMs: 3000,
    autoCueOnAirStart: true,
    autoCueOnAirEnding: true,
    autoCueOnAirEnded: true,
    autoCueOnError: true,
  },

  obsEvents: {
    subscribe: [
      'SceneTransitionStarted', 'SceneTransitionEnded',
      'CurrentProgramSceneChanged', 'InputMuteStateChanged',
    ],
    /**
     * 转场大提醒规则（C-REQ-582 / 584）。
     * 只对**外部**触发的转场弹（我方宏驱动的转场由意图对账过滤掉，C-REQ-583）。
     * durationMs 与 requiresAck 都可按场景单独配置。
     */
    transitionAlerts: [
      { scene: 'REPLAY', title: '进入回放', priority: 'P1', sound: 'beep', durationMs: 8000, requiresAck: false },
      { scene: 'LIVE',   title: '已回直播', priority: 'P2', sound: 'none', durationMs: 6000, requiresAck: false },
    ],
  },
};

// ─────────────────────────────────────────────────────────────
// 分组（设置页的分类、卡片顺序与标题）
// ─────────────────────────────────────────────────────────────
/**
 * 设置页的「一级分类」，按操作场景与使用频率清晰归类：
 *   常用与外观 → 比赛、曲库与互动 → 画面、解说与提示 → 设备连接与场景 → 回放、转场与编排 → 系统、存储与日志
 */
export const CONFIG_TIERS = [
  { id: 'basic',  label: '常用与外观',       desc: '功能开关、比赛模式、OBS 输出风格与待机画面' },
  { id: 'match',  label: '比赛、曲库与互动', desc: '计分选曲、线下赛联动、国服同步、游戏音频与抽奖' },
  { id: 'live',   label: '画面、解说与提示', desc: '解说提示、摄像头叠加、导播提示与渲染动画' },
  { id: 'device', label: '设备连接与场景',   desc: 'OBS、vMix 地址端口与场景 / 源名称映射' },
  { id: 'replay', label: '回放、转场与编排', desc: '回放裁切、时序、OBS 转场、倒计时与自动提示' },
  { id: 'data',   label: '系统、存储与日志', desc: '本机服务与安全、媒体库、数据目录与日志' },
];

export const CONFIG_GROUPS = [
  // ── 常用与外观 ──
  {
    id: 'features', label: '功能开关', tier: 'basic',
    desc: '按需启用外部设备与回放链路（默认全关）。勾选保存后立即生效，无需重启。',
  },
  {
    id: 'appearance', label: '比赛模式与输出风格', tier: 'basic',
    aliases: ['theme', 'competition'],
    desc: '全局团队/单人赛模式，以及全部 OBS 输出画面的强调色主题与明暗风格。',
  },
  {
    id: 'standby', label: '待机画面', tier: 'basic',
    desc: '直播待机画面（/render/standby）的赛事文案与显示开关；日常推荐在带实时预览的「待机」页修改。',
  },

  // ── 比赛、曲库与互动 ──
  {
    id: 'match', label: '比赛计分与扫码选曲', tier: 'match',
    desc: '扫码选曲二维码的局域网 / 公网入口地址，以及随机选曲默认使用的难度。',
  },
  {
    id: 'offline', label: '线下赛联动', tier: 'match',
    desc: '总开关开启后，比赛名称、比分条、解说赛程条与待机名称由线下赛（/offline）当前场次接管。',
  },
  {
    id: 'cnMusic', label: '国服曲库与定数', tier: 'match',
    desc: '从 LXNS 公共 API 拉取国服曲目与定数；有变化时先在曲目库弹窗确认，不直接覆写。',
  },
  {
    id: 'gameAudio', label: '游戏音频预览', tier: 'match',
    desc: '只读扫描本地游戏目录中的 cueFile 音频，为随机选曲与选手选曲展示播放短预览。',
  },
  {
    id: 'lottery', label: '抽奖与现场签到', tier: 'match',
    desc: '扫码签到地址、抽奖滚动时长，以及可选的第三方表单中继轮询。',
  },

  // ── 画面、解说与提示 ──
  {
    id: 'cast', label: '解说提示叠加（/cast）', tier: 'live',
    desc: '解说端提示预览面板的模板、位置、尺寸与显示元素。保存后 OBS 源即时生效。',
  },
  {
    id: 'castcam', label: '解说摄像头叠加（/render/castcam）', tier: 'live',
    desc: '1920×1080 透明摄像头 UI：赛事 Logo、图片轮播位与底部赛程提示条。',
  },
  {
    id: 'cue', label: '导播提示与话术', tier: 'live',
    desc: '提示声音、未回执提醒策略与历史保留；配额 / TTL / 自定义话术收纳在高级项。',
  },
  {
    id: 'render', label: '叠加渲染与动画', tier: 'live',
    desc: 'OBS 浮窗浏览器源画布尺寸、图片预加载与断线兜底；默认入出场动画与致谢速度在高级项。',
  },

  // ── 设备连接与场景 ──
  {
    id: 'obs', label: 'OBS 连接', tier: 'device', feature: 'obs',
    desc: 'OBS WebSocket 服务（工具 → WebSocket 服务器设置）。双机部署填 OBS 机 IP。',
  },
  {
    id: 'vmix', label: 'vMix 连接', tier: 'device', feature: 'vmix',
    desc: 'vMix Web API 端口（设置 → Web Controller，默认 8088）。无鉴权，切勿暴露公网。',
  },
  {
    id: 'scenes', label: 'OBS 场景名与源名', tier: 'device', feature: 'obs',
    desc: '必须与 OBS 中的场景名、源名逐字一致，供回放切屏与慢放静音使用。',
  },

  // ── 回放、转场与编排 ──
  {
    id: 'clip', label: '回放裁切', tier: 'replay', feature: 'replay',
    desc: '回溯量 XX 范围、出点模式、帧率与帧级微调步长。',
  },
  {
    id: 'replay', label: '回放与时序', tier: 'replay', feature: 'replay',
    desc: '默认通道、事件库、打点补偿与转场兜底超时；底层轮询与心跳参数在高级项。',
  },
  {
    id: 'transitions', label: 'OBS 转场', tier: 'replay', feature: 'transitions',
    desc: '进出回放的转场名称与时长。Stinger 的 Transition Point 须在 OBS 内手动设置。',
  },
  {
    id: 'countdown', label: '倒计时与编排', tier: 'replay', feature: 'replay',
    desc: '回放编排开关、默认提前量与自动执行总闸；升级梯度与预设在高级项。',
  },
  {
    id: 'integration', label: '回放自动提示与 OBS 事件', tier: 'replay', feature: 'replay',
    desc: '回放相位自动向解说/导播投递提示的开关，以及外部 OBS 转场大提醒规则。',
  },

  // ── 系统、存储与日志 ──
  {
    id: 'server', label: '服务、端口与安全', tier: 'data',
    desc: '监听地址、双端口、本机标识与外网输出总开关。密码建议通过「后台密码设置」页修改。',
  },
  {
    id: 'media', label: '媒体库', tier: 'data',
    desc: '上传大小限制、缩略图生成与目录直投自动索引。',
  },
  {
    id: 'data', label: '数据与模板目录', tier: 'data',
    desc: '模板热重载、加载校验与实体自动备份；磁盘路径参数收纳在高级项。',
  },
  {
    id: 'logging', label: '日志', tier: 'data',
    desc: '结构化 JSONL 日志的输出级别与自动清理保留天数。',
  },
];

// ─────────────────────────────────────────────────────────────
// 字段 schema —— 设置页据此自动渲染，服务端据此校验
// ─────────────────────────────────────────────────────────────
/** @type {Array<{path:string,label:string,type:FieldType,group:string,section?:string,help?:string,min?:number,max?:number,step?:number,options?:string[],optionLabels?:Record<string,string>,restart?:boolean,sensitive?:boolean,advanced?:boolean,wide?:boolean,danger?:boolean,placeholder?:string,unit?:string}>} */
export const FIELD_SCHEMA = [
  // ── 功能开关 ★ 默认全关 ──
  { path: 'features.obs', label: 'OBS 控制', type: 'boolean', group: 'features',
    help: '开启 OBS WebSocket 连接与场景 / 源 / 转场请求。关闭时本机不会连接 OBS。' },
  { path: 'features.vmix', label: 'vMix 控制', type: 'boolean', group: 'features',
    help: '开启 vMix HTTP API 连接、心跳与全部调用。关闭时不会访问 vMix，回放功能一并停用。' },
  { path: 'features.replay', label: '回放功能（依赖 vMix）', type: 'boolean', group: 'features',
    help: '开启 /replay 控制器、裁切 / 上屏 / 回程与回放轮询。需同时开启「vMix 控制」。' },
  { path: 'features.transitions', label: '回放转场（依赖 OBS）', type: 'boolean', group: 'features',
    help: '开启 /transitions 面板、转场切换与场景覆盖重读。需同时开启「OBS 控制」。' },

  // ── 比赛模式与输出风格（合并 competition + theme） ──
  { path: 'competition.mode', label: '比赛模式', type: 'select', group: 'appearance',
    options: ['team', 'solo'],
    optionLabels: {
      team: '团队赛（显示队伍名 + 队标 + 选手名）',
      solo: '单人赛（仅显示选手名，自动隐藏队伍区）',
    },
    help: '两种模式共用同一套叠加模板，切换即时生效。' },
  { path: 'theme.scheme', label: 'OBS 输出配色主题', type: 'select', group: 'appearance',
    options: ['default', 'official', 'xverse'],
    optionLabels: {
      default: '经典金（深灰 + 琥珀金）',
      official: 'CHUNITHM 官网（青蓝霓虹）',
      xverse: 'CHUNITHM X-VERSE-X（洋红 + 青霓虹）',
    },
    help: '统一影响所有输出给 OBS 的场景，不动选手侧颜色与提示优先级色。' },
  { path: 'theme.style', label: 'OBS 输出明暗风格', type: 'select', group: 'appearance',
    options: ['dark', 'light'],
    optionLabels: {
      dark: '深色风格（深灰面板 + 浅色字）',
      light: '明亮风格（半透明白面板 + 深色字 + 浅色动态底）',
    },
    help: '切换后 19 套叠加模板与整屏场景即时换肤，无需重开 OBS 源。' },

  // ── 直播待机画面 ──
  { path: 'standby.eventName', label: '赛事名称', type: 'string', group: 'standby', section: '画面文案',
    placeholder: '如：苏锡常镇 4TH', help: '显示在顶栏「CHUNITHM /」后方及右下角赛事标签。' },
  { path: 'standby.statusText', label: '右上角状态字', type: 'string', group: 'standby', section: '画面文案',
    placeholder: 'STANDBY', help: '例如 STANDBY / STARTING / 准备中。' },
  { path: 'standby.matchName', label: '比赛名称', type: 'string', group: 'standby', section: '画面文案',
    placeholder: '如：八强赛 A 组 第 1 场', help: '画面中央大字；开启「跟随比赛计分」时由当前局名称自动覆盖。' },
  { path: 'standby.matchTime', label: '比赛时间', type: 'string', group: 'standby', section: '画面文案',
    placeholder: '如：2026-10-26 19:00', help: '按原样显示在「比赛时间 / TIME」下方，留空显示「待定」。' },
  { path: 'standby.note', label: '底部滚动文案', type: 'string', group: 'standby', section: '画面文案', wide: true,
    placeholder: '欢迎来到现场 · 比赛即将开始 · 请选手就位',
    help: '底部横向滚动公告，用 · 或 | 分隔条目；留空隐藏整条。' },
  { path: 'standby.followMatch', label: '比赛名称跟随当前赛程', type: 'boolean', group: 'standby', section: '显示与联动',
    help: '开启后中央大字自动同步「比赛计分」（或线下赛）当前场次名称。' },
  { path: 'standby.showClock', label: '显示实时时钟', type: 'boolean', group: 'standby', section: '显示与联动',
    help: '右上角显示本机实时时间（时:分:秒）。' },
  { path: 'standby.showMascot', label: '显示看板娘立绘', type: 'boolean', group: 'standby', section: '显示与联动',
    help: '关闭后仅保留文字与动态背景。' },

  // ── 比赛计分与扫码选曲 ──
  { path: 'match.defaultDifficulty', label: '随机选曲默认难度', type: 'select', group: 'match',
    options: ['basic', 'advanced', 'expert', 'master', 'ultima'],
    optionLabels: {
      basic: 'BASIC（绿）',
      advanced: 'ADVANCED（橙）',
      expert: 'EXPERT（红）',
      master: 'MASTER（紫）',
      ultima: 'ULTIMA（黑）',
    },
    help: '随机选曲优先使用该难度；谱面不存在时自动回退到可用难度。' },
  { path: 'match.pickBaseUrl', label: '局域网选曲地址', type: 'string', group: 'match', wide: true,
    placeholder: 'http://192.168.1.10:3000',
    help: '可选。内网手机扫码访问本机的地址（切勿填 localhost / 127.0.0.1）。留空自动探测。' },
  { path: 'match.publicPickBaseUrl', label: '公网选曲地址', type: 'string', group: 'match', wide: true,
    placeholder: 'https://event.example.com',
    help: '可选。填写后优先用此地址生成选曲二维码（推荐指向 remote/ 公网入口）。' },

  // ── 线下赛联动 ──
  { path: 'offline.enabled', label: '启用线下赛模式（总开关）', type: 'boolean', group: 'offline', wide: true,
    help: '开启后：比赛名称、比分条、解说赛程条与待机名称由 /offline 当前场次接管，/pick 扫码自动跳至线下赛选曲页 /mpick。日常也可在 /offline 顶部一键切换。' },
  { path: 'offline.libDay1', label: 'DAY1 自定义曲库 ID', type: 'string', group: 'offline',
    placeholder: '留空则从主曲库随机', help: '填自定义曲库 ID（在 /libraries 页一键绑定或复制）。' },
  { path: 'offline.libDay2', label: 'DAY2 自定义曲库 ID', type: 'string', group: 'offline',
    placeholder: '留空则从主曲库随机', help: 'DAY2 赛程使用的自定义曲库 ID。' },

  // ── 国服曲库与定数（LXNS 公共 API）──
  { path: 'cnMusic.autoSync', label: '自动定时同步国服数据', type: 'boolean', group: 'cnMusic', wide: true,
    help: '开启后按间隔向 LXNS 公共 API 拉取国服曲目与定数，仅生成待确认补丁，仍在 /music 手动确认。' },
  { path: 'cnMusic.intervalHours', label: '自动同步间隔', type: 'number', group: 'cnMusic', min: 1, max: 168, step: 1, unit: '小时',
    help: '建议 24 小时或更长，避免频繁请求公共 API。' },
  { path: 'cnMusic.version', label: 'API 游戏版本号', type: 'number', group: 'cnMusic', min: 10000, max: 99999, step: 500,
    help: 'LXNS API 的 version 参数，默认 24000（X-VERSE）。不确定时保持默认。' },
  { path: 'cnMusic.apiBase', label: 'API 基础地址', type: 'url', group: 'cnMusic', advanced: true, wide: true,
    placeholder: 'https://maimai.lxns.net', help: '默认使用 LXNS 公共 API，仅需镜像或自建代理时修改。' },
  { path: 'cnMusic.timeoutMs', label: 'API 请求超时', type: 'ms', group: 'cnMusic', min: 3000, max: 120000, step: 1000, advanced: true },

  // ── 游戏音频预览 ──
  { path: 'gameAudio.enabled', label: '启用游戏音频预览', type: 'boolean', group: 'gameAudio', wide: true,
    help: '开启后，随机选曲与选手选曲展示在 OBS 中播放本地曲目短预览；关闭时不读取任何游戏文件。' },
  { path: 'gameAudio.gameDir', label: '游戏安装根目录', type: 'string', group: 'gameAudio', wide: true,
    placeholder: '例如 D:\\CHUNITHM\\bin 或 D:\\chuni',
    help: '包含 data 与 option（或 bin/option）的目录；同时供 /music 导入日服定数与曲绘（只读）。' },
  { path: 'gameAudio.previewSeconds', label: '单曲预览时长', type: 'number', group: 'gameAudio', min: 3, max: 120, step: 1, unit: '秒',
    help: '每首曲目最多播放的时长。' },
  { path: 'gameAudio.volume', label: '预览音量', type: 'number', group: 'gameAudio', min: 0, max: 1, step: 0.05,
    help: '浏览器源内音量（0–1），仍受 OBS 混合器音量控制。' },
  { path: 'gameAudio.useGamePreview', label: '优先使用官方预览片段（副歌）', type: 'boolean', group: 'gameAudio', wide: true,
    help: '开启时读取 ACB 内的预览起止点；关闭时统一从下方「无标记起点」截取。' },
  { path: 'gameAudio.fallbackStartSec', label: '无预览标记起点', type: 'number', group: 'gameAudio', min: 0, max: 3600, step: 1, unit: '秒', advanced: true,
    help: 'ACB 未记录预览时间时的起始秒数，默认 0（歌曲开头）。' },
  { path: 'gameAudio.cacheLimitMB', label: 'WAV 缓存上限', type: 'number', group: 'gameAudio', min: 64, max: 8192, step: 64, unit: 'MB', advanced: true,
    help: '解码后的短 WAV 缓存在 data/audio-cache，超出后按最旧清理。' },

  // ── 抽奖与签到 ──
  { path: 'lottery.spinMs', label: '抽奖滚动时长', type: 'ms', group: 'lottery', min: 500, max: 15000, step: 100,
    help: '名单滚动到揭晓结果的时间，默认 2800ms。' },
  { path: 'lottery.joinBaseUrl', label: '局域网签到地址', type: 'string', group: 'lottery', wide: true,
    placeholder: 'http://192.168.1.10:3000',
    help: '可选。内网手机扫码签到的地址（勿填 localhost / 127.0.0.1）。留空自动探测。' },
  { path: 'lottery.publicJoinUrl', label: '公网签到地址', type: 'string', group: 'lottery', wide: true,
    placeholder: 'https://event.example.com',
    help: '可选。填写后优先用此地址生成签到二维码（推荐指向 remote/ 公网入口）。' },
  { path: 'lottery.relayUrl', label: '第三方表单中继 URL', type: 'string', group: 'lottery', advanced: true, wide: true,
    placeholder: 'https://your-worker.workers.dev/entries',
    help: '可选。服务端主动轮询云函数 / Worker 拉取远程报名 JSON，无需公网入站。' },
  { path: 'lottery.relayToken', label: '中继认证 Token', type: 'password', group: 'lottery', sensitive: true, advanced: true,
    help: '发往中继 URL 的 Authorization: Bearer 令牌（可选）。' },
  { path: 'lottery.relayPollMs', label: '中继轮询间隔', type: 'ms', group: 'lottery', min: 3000, max: 300000, step: 1000, advanced: true },

  // ── 解说提示叠加（/cast）──
  { path: 'cast.template', label: '提示模板', type: 'select', group: 'cast', section: '模板与布局',
    options: ['panel', 'ticker', 'minimal', 'classic'],
    optionLabels: {
      panel: '提示面板（带标题栏 · 推荐）',
      ticker: '底部单行横条',
      minimal: '无底板浮动卡片',
      classic: '经典居中大提示',
    } },
  { path: 'cast.position', label: '提示停靠位置', type: 'select', group: 'cast', section: '模板与布局',
    options: ['bottom', 'top', 'left', 'right'],
    optionLabels: { bottom: '底部', top: '顶部', left: '左侧', right: '右侧' },
    help: 'classic 模板固定居中，ticker 固定底部。' },
  { path: 'cast.background', label: '画面背景', type: 'select', group: 'cast', section: '模板与布局',
    options: ['transparent', 'dark', 'dynamic'],
    optionLabels: {
      transparent: '透明叠加（OBS 浏览器源默认）',
      dark: '深色整屏（独立监视器）',
      dynamic: '直播间动态背景（HDMI 副屏）',
    } },
  { path: 'cast.accent', label: '强调色', type: 'color', group: 'cast', section: '模板与布局',
    help: '标题与面板描边色；P0–P3 优先级警示色保持独立。' },
  { path: 'cast.title', label: '左上角标题', type: 'string', group: 'cast', section: '模板与布局', placeholder: '解说提示' },
  { path: 'cast.cueTitle', label: '提示区标题', type: 'string', group: 'cast', section: '模板与布局', placeholder: '提示预览' },
  { path: 'cast.opacity', label: '面板不透明度', type: 'number', group: 'cast', section: '模板与布局', min: 0.35, max: 1, step: 0.05 },
  { path: 'cast.scale', label: '提示文字缩放', type: 'number', group: 'cast', section: '模板与布局', min: 0.7, max: 1.5, step: 0.05 },
  { path: 'cast.maxCues', label: '同屏最多显示条数', type: 'number', group: 'cast', section: '模板与布局', min: 1, max: 3, step: 1 },
  { path: 'cast.showMatch', label: '显示比赛 / 比分条', type: 'boolean', group: 'cast', section: '显示元素',
    help: '在顶部显示当前局名、双方比分与当前曲目。' },
  { path: 'cast.showClock', label: '显示时钟', type: 'boolean', group: 'cast', section: '显示元素' },
  { path: 'cast.showBrand', label: '显示左上角标识与标题', type: 'boolean', group: 'cast', section: '显示元素' },
  { path: 'cast.showAudio', label: '显示声音解锁状态', type: 'boolean', group: 'cast', section: '显示元素',
    help: 'OBS 浏览器源内建议关闭，避免右上角常驻状态标。' },
  { path: 'cast.ackButton', label: '显示「收到」确认按钮', type: 'boolean', group: 'cast', section: '显示元素',
    help: '用于普通浏览器 / 平板解说端；OBS 源无法点击，建议关闭（等价于 ?ack=1）。' },

  // ── 解说摄像头叠加（/render/castcam）──
  { path: 'cast.camLogo', label: '比赛 Logo 图片', type: 'string', group: 'castcam', section: 'Logo 与标题', wide: true,
    placeholder: '/media/xxx.png', help: '1920×1080 透明 UI 角落的赛事 Logo，可从图片库直接选取。' },
  { path: 'cast.camLogoPosition', label: 'Logo 位置', type: 'select', group: 'castcam', section: 'Logo 与标题',
    options: ['top-left', 'top-right'],
    optionLabels: { 'top-left': '左上角', 'top-right': '右上角' } },
  { path: 'cast.camLogoWidth', label: 'Logo 最大宽度', type: 'number', group: 'castcam', section: 'Logo 与标题', min: 80, max: 480, step: 10, unit: 'px' },
  { path: 'cast.camEventTitle', label: '赛事主标题', type: 'string', group: 'castcam', section: 'Logo 与标题', placeholder: '解说机位' },
  { path: 'cast.camEventSub', label: '英文副标题', type: 'string', group: 'castcam', section: 'Logo 与标题', placeholder: 'COMMENTARY' },
  { path: 'cast.camAccent', label: '摄像头 UI 强调色', type: 'color', group: 'castcam', section: 'Logo 与标题' },
  { path: 'cast.camCarouselImages', label: '轮播图片列表', type: 'list', group: 'castcam', section: '图片轮播位', wide: true,
    help: '逗号分隔的图片地址（/media/... 或 http(s)），留空隐藏轮播位。' },
  { path: 'cast.camCarouselPosition', label: '轮播位停靠角', type: 'select', group: 'castcam', section: '图片轮播位',
    options: ['top-right', 'top-left', 'bottom-right', 'bottom-left'],
    optionLabels: { 'top-right': '右上角', 'top-left': '左上角', 'bottom-right': '右下角', 'bottom-left': '左下角' } },
  { path: 'cast.camCarouselWidth', label: '轮播位宽度', type: 'number', group: 'castcam', section: '图片轮播位', min: 120, max: 600, step: 10, unit: 'px' },
  { path: 'cast.camCarouselIntervalMs', label: '轮播切换间隔', type: 'ms', group: 'castcam', section: '图片轮播位', min: 1000, max: 60000, step: 500 },
  { path: 'cast.camTickerShow', label: '显示赛程提示条', type: 'boolean', group: 'castcam', section: '赛程提示条' },
  { path: 'cast.camTickerShowUpcoming', label: '显示「即将进行」', type: 'boolean', group: 'castcam', section: '赛程提示条' },
  { path: 'cast.camTickerShowLive', label: '显示 LIVE 徽标', type: 'boolean', group: 'castcam', section: '赛程提示条' },
  { path: 'cast.camTickerPosition', label: '提示条位置', type: 'select', group: 'castcam', section: '赛程提示条',
    options: ['bottom', 'top'], optionLabels: { bottom: '底部', top: '顶部' } },
  { path: 'cast.camTickerOpacity', label: '提示条不透明度', type: 'number', group: 'castcam', section: '赛程提示条', min: 0.35, max: 1, step: 0.05 },
  { path: 'cast.camTickerCurrentLabel', label: '「正在进行」标签文案', type: 'string', group: 'castcam', section: '赛程提示条', placeholder: '正在进行' },
  { path: 'cast.camTickerUpcomingLabel', label: '「即将进行」标签文案', type: 'string', group: 'castcam', section: '赛程提示条', placeholder: '即将进行' },

  // ── 导播提示与话术 ──
  { path: 'cue.sound.enabled', label: '启用声音提示', type: 'boolean', group: 'cue' },
  { path: 'cue.sound.volume', label: '提示音量', type: 'number', group: 'cue', min: 0, max: 1, step: 0.05 },
  { path: 'cue.ack.repeatMs', label: '未回执重复提醒间隔', type: 'ms', group: 'cue', min: 1000, max: 60000, step: 500 },
  { path: 'cue.ack.maxRepeats', label: '未回执重复上限', type: 'number', group: 'cue', min: 0, max: 30, step: 1, unit: '次',
    help: '超过次数后停止声音并升级为导播页红色告警。' },
  { path: 'cue.history.retainHours', label: '提示历史保留时长', type: 'number', group: 'cue', min: 1, max: 72, step: 1, unit: '小时' },
  { path: 'cue.channels', label: '受众频道', type: 'list', group: 'cue', advanced: true, wide: true,
    help: '逗号分隔，默认 director, cast。' },
  { path: 'cue.maxVisible', label: '各优先级同屏上限（JSON）', type: 'json', group: 'cue', advanced: true,
    help: '如 {"P0":1,"P1":1,"P2":2,"P3":5}。' },
  { path: 'cue.defaultTtlMs', label: '各优先级默认 TTL（JSON）', type: 'json', group: 'cue', advanced: true,
    help: '单位毫秒，null 表示需手动清除。' },
  { path: 'cue.templates', label: '自定义话术模板（JSON）', type: 'json', group: 'cue', advanced: true,
    help: '同 id 可覆盖内置 T1–T14；推荐在 /cues 页面用表格编辑。' },

  // ── 叠加渲染与动画 ──
  { path: 'render.canvas.width', label: '画布宽度', type: 'number', group: 'render', min: 320, max: 7680, step: 1, unit: 'px',
    help: '⚠️ OBS 画布 / NDI 输出 / vMix 回放会话三者分辨率与帧率须完全一致。' },
  { path: 'render.canvas.height', label: '画布高度', type: 'number', group: 'render', min: 240, max: 4320, step: 1, unit: 'px' },
  { path: 'render.preloadImages', label: '图片预加载', type: 'boolean', group: 'render',
    help: '等待图片解码完成再上屏，避免露出半张图。' },
  { path: 'render.keepLastFrameOnDisconnect', label: '断线保持最后一帧', type: 'boolean', group: 'render',
    help: '建议保持开启：WS 临时断开时不清空直播画面。' },
  { path: 'render.defaultTarget', label: '默认渲染目标', type: 'select', group: 'render', advanced: true,
    options: ['main', 'credits'], optionLabels: { main: '主浮窗（main）', credits: '致谢（credits）' } },
  { path: 'render.autoReconnectMs', label: '断线重连起始间隔', type: 'ms', group: 'render', min: 200, max: 10000, step: 100, advanced: true },
  { path: 'render.autoReconnectMaxMs', label: '断线重连最大间隔', type: 'ms', group: 'render', min: 1000, max: 60000, step: 500, advanced: true },
  { path: 'animations.defaultIn', label: '默认入场动画', type: 'select', group: 'render', advanced: true,
    options: ['none', 'fadeIn', 'fadeUp', 'fadeDown', 'slideLeft', 'slideRight', 'slideUp', 'slideDown', 'scaleIn', 'wipeRight', 'blurIn'] },
  { path: 'animations.defaultOut', label: '默认出场动画', type: 'select', group: 'render', advanced: true,
    options: ['none', 'fadeIn', 'fadeOut', 'fadeUp', 'fadeDown', 'slideLeft', 'slideRight', 'slideUp', 'slideDown', 'scaleIn', 'wipeRight', 'blurIn'] },
  { path: 'animations.defaultDurationMs', label: '默认动画时长', type: 'ms', group: 'render', advanced: true, min: 0, max: 5000, step: 50 },
  { path: 'credits.defaultSpeedPxPerSec', label: '致谢默认滚动速度', type: 'number', group: 'render', advanced: true, min: 5, max: 400, step: 5, unit: 'px/s' },
  { path: 'credits.defaultMode', label: '致谢默认滚动模式', type: 'select', group: 'render', advanced: true,
    options: ['loop', 'once'], optionLabels: { loop: '循环滚动（loop）', once: '播放一次（once）' } },

  // ── OBS 连接 ──
  { path: 'obs.host', label: 'OBS 主机地址', type: 'string', group: 'obs', placeholder: '127.0.0.1', restart: true,
    help: '双机模式下填 OBS 所在机器 IP，如 192.168.10.11。' },
  { path: 'obs.port', label: 'OBS 端口', type: 'port', group: 'obs', restart: true,
    help: 'obs-websocket v5 默认端口 4455。' },
  { path: 'obs.password', label: 'OBS 密码', type: 'password', group: 'obs', sensitive: true, restart: true, wide: true,
    help: '在 OBS → 工具 → WebSocket 服务器设置查看；留空表示未开启鉴权。' },

  // ── vMix 连接 ──
  { path: 'vmix.host', label: 'vMix 主机地址', type: 'string', group: 'vmix', placeholder: '127.0.0.1', restart: true,
    help: '双机模式下填 vMix 所在机器 IP，如 192.168.10.12。' },
  { path: 'vmix.port', label: 'vMix API 端口', type: 'port', group: 'vmix', restart: true,
    help: 'vMix → 设置 → Web Controller，默认 8088。' },

  // ── 场景与源 ──
  { path: 'scenes.live', label: 'LIVE 场景名', type: 'string', group: 'scenes', section: '场景名称', help: '直播场景 = CLEAN + 浮窗。' },
  { path: 'scenes.replay', label: 'REPLAY 场景名', type: 'string', group: 'scenes', section: '场景名称', help: '回放场景 = vMix 回传 NDI + REPLAY 标识 + 浮窗。' },
  { path: 'scenes.clean', label: 'CLEAN 场景名', type: 'string', group: 'scenes', section: '场景名称', help: '唯一送往 vMix 的干净场景，挂 NDI Dedicated Output 滤镜。' },
  { path: 'sources.replayNdi', label: 'vMix 回放源名', type: 'string', group: 'scenes', section: '源名称', help: 'OBS 中指向 vMix Output 2 的 NDI 源名称。' },
  { path: 'sources.gameAudio', label: '游戏音频源名', type: 'string', group: 'scenes', section: '源名称', help: '开启「慢放自动静音」时控制静音的音频源名。' },

  // ── 回放裁切 ──
  { path: 'clip.defaultLookbackMs', label: '默认回溯量 XX', type: 'ms', group: 'clip', min: 1000, max: 600000, step: 500,
    help: '裁切起点相对当前时刻往回的时长。' },
  { path: 'clip.minLookbackMs', label: '回溯量下限', type: 'ms', group: 'clip', min: 100, max: 60000, step: 100 },
  { path: 'clip.maxLookbackMs', label: '回溯量上限', type: 'ms', group: 'clip', min: 1000, max: 600000, step: 500,
    help: '⚠️ 须 ≤ vMix 回放会话缓冲容量（R10），超出会导致入点静默截断。' },
  { path: 'clip.defaultOutPointMode', label: '默认出点模式', type: 'select', group: 'clip',
    options: ['follow-now', 'manual', 'fixed-length'],
    optionLabels: {
      'follow-now': '跟随当前时刻（follow-now）',
      manual: '开放出点 · 手动延长（manual）',
      'fixed-length': '固定时长截取（fixed-length）',
    } },
  { path: 'clip.fixedLengthMs', label: '固定截取时长', type: 'ms', group: 'clip', min: 500, max: 300000, step: 500 },
  { path: 'clip.frameRate', label: '基准帧率', type: 'number', group: 'clip', min: 1, max: 240, step: 1, unit: 'fps',
    help: '用于帧↔秒换算显示，须与 OBS / vMix 会话一致。' },
  { path: 'clip.fineTuneFrames', label: '微调步长', type: 'number', group: 'clip', min: 1, max: 600, step: 1, unit: '帧',
    help: '⚠️ 单位是**帧**而非秒（陷阱 #19）。' },
  { path: 'clip.stepMs', label: '滑杆步进', type: 'ms', group: 'clip', min: 100, max: 5000, step: 100, advanced: true },
  { path: 'clip.warnThreshold', label: '缓冲预警比例', type: 'number', group: 'clip', min: 0.1, max: 1, step: 0.05, advanced: true,
    help: 'XX 超过 maxLookbackMs 该比例时黄色预警（默认 0.8）。' },
  { path: 'clip.presets', label: '快捷回溯预设（ms）', type: 'list-number', group: 'clip', advanced: true, wide: true,
    help: '逗号分隔，默认 5000, 8000, 12000, 20000, 30000, 45000。' },
  { path: 'clip.markVariant', label: '打点函数变体', type: 'select', group: 'clip', advanced: true,
    options: ['ReplayMarkInOut', 'ReplayMarkInOutLive', 'ReplayMarkInOutRecorded'],
    help: '⚠️ 依现场实测结果（R8）调整。' },

  // ── 回放与时序 ──
  { path: 'replay.channel', label: '默认通道', type: 'select', group: 'replay',
    options: ['A', 'B'], optionLabels: { A: '通道 A', B: '通道 B' } },
  { path: 'replay.eventList', label: '默认事件库', type: 'number', group: 'replay', min: 1, max: 20, step: 1 },
  { path: 'replay.speed', label: '回放速度', type: 'number', group: 'replay', min: 0.1, max: 1, step: 0.05, unit: '×',
    help: '音游赛事建议保持 1.0，慢放会导致音画失步与降调。' },
  { path: 'replay.markDelayMs', label: '打点补偿（markDelayMs）', type: 'ms', group: 'replay', min: 0, max: 2000, step: 10,
    help: '按操作员所见画面延迟 L 填写，默认 200ms，防止把精彩瞬间切在事件外。' },
  { path: 'replay.transitionTimeoutMs', label: '转场超时兜底', type: 'ms', group: 'replay', min: 200, max: 20000, step: 100,
    help: 'OBS 转场完成事件未达时的兜底时长。' },
  { path: 'replay.holdFirstFrame', label: '上屏首帧定格', type: 'boolean', group: 'replay',
    help: '上屏后先暂停在首帧再过转场，掩盖延迟抖动，强烈建议开启。' },
  { path: 'replay.slowMotionMute', label: '慢放自动静音游戏音轨', type: 'boolean', group: 'replay',
    help: '速度低于阈值时自动静音游戏音频源，恢复后解除。' },
  { path: 'replay.slowMotionThreshold', label: '慢放静音阈值', type: 'number', group: 'replay', min: 0.1, max: 1, step: 0.05, advanced: true },
  { path: 'replay.pollIntervalMs', label: 'vMix XML 轮询间隔', type: 'ms', group: 'replay', min: 50, max: 2000, step: 10, advanced: true },
  { path: 'replay.stableSamples', label: '状态稳定性采样数', type: 'number', group: 'replay', min: 1, max: 20, step: 1, advanced: true,
    help: '连续 N 次读到同一值才确认状态，防止瞬态误判。' },
  { path: 'replay.progressIntervalMs', label: '进度上报间隔', type: 'ms', group: 'replay', min: 50, max: 2000, step: 50, advanced: true },
  { path: 'replay.endingThresholdMs', label: '即将结束提醒阈值', type: 'ms', group: 'replay', min: 200, max: 30000, step: 100, advanced: true,
    help: '剩余时长低于此值时触发一次 air:ending。' },
  { path: 'replay.preflightCacheMs', label: '预检缓存有效期', type: 'ms', group: 'replay', min: 0, max: 30000, step: 500, advanced: true },
  { path: 'replay.hwHeartbeatMs', label: 'vMix 心跳间隔', type: 'ms', group: 'replay', min: 500, max: 30000, step: 500, advanced: true },
  { path: 'replay.vmixTimeoutMs', label: 'vMix 请求超时', type: 'ms', group: 'replay', min: 500, max: 30000, step: 500, advanced: true },
  { path: 'replay.faultTimeoutMs', label: '瞬态超时保护', type: 'ms', group: 'replay', min: 1000, max: 30000, step: 500, advanced: true,
    help: 'MARKING / RETURNING 等瞬态最长存活时间，超时强制转 FAULT。' },

  // ── 转场 ──
  { path: 'transitions.replayEnter.transitionName', label: '进入回放转场名', type: 'string', group: 'transitions',
    help: '建议使用 Stinger，并在 OBS 中手动将 Transition Point 设在不透明区正中。' },
  { path: 'transitions.replayEnter.durationMs', label: '进入回放时长', type: 'ms', group: 'transitions', min: 0, max: 20000, step: 50 },
  { path: 'transitions.replayExit.transitionName', label: '退出回放转场名', type: 'string', group: 'transitions',
    help: '回直播建议用 Cut，本地画面即时可用无穿帮。' },
  { path: 'transitions.replayExit.durationMs', label: '退出回放时长', type: 'ms', group: 'transitions', min: 0, max: 20000, step: 50 },
  { path: 'transitions.pollOverrideIntervalMs', label: '场景覆盖重读间隔', type: 'ms', group: 'transitions', min: 5000, max: 600000, step: 1000, advanced: true },
  { path: 'transitions.sceneOverrides', label: '场景转场覆盖表（JSON）', type: 'json', group: 'transitions', advanced: true,
    help: '⚠️ OBS 不会推送覆盖变更事件，须定期重读（B-REQ-3001）。' },

  // ── 倒计时与编排 ──
  { path: 'orchestration.enable', label: '启用回放编排', type: 'boolean', group: 'countdown' },
  { path: 'orchestration.dryRun', label: '预演模式（不发写指令）', type: 'boolean', group: 'countdown',
    help: '走完倒计时与提示流程但不调用 vMix/OBS 写接口，适合彩排。' },
  { path: 'countdown.defaultLeadMs', label: '默认提前量', type: 'ms', group: 'countdown', min: 1000, max: 600000, step: 1000 },
  { path: 'countdown.allowAutoExecute', label: '允许到点自动执行（高危总闸）', type: 'boolean', group: 'countdown', danger: true,
    help: '⚠️ 关闭时导播页的「到点自动执行」复选框不可用，必须人工点确认。' },
  { path: 'countdown.autoExecuteDefault', label: '编排默认勾选自动执行（高危）', type: 'boolean', group: 'countdown', danger: true,
    help: '⚠️ 开启后倒计时归零会直接触发回放/回程宏。' },
  { path: 'countdown.tickAdaptive', label: '自适应倒计时刷新粒度', type: 'boolean', group: 'countdown', advanced: true,
    help: '剩余 >60s 走 1s、≤10s 走 100ms，推荐保持开启。' },
  { path: 'countdown.leadPresetsMs', label: '提前量快捷预设（ms）', type: 'list-number', group: 'countdown', advanced: true, wide: true,
    help: '逗号分隔，默认 60000, 30000, 15000, 10000, 5000, 3000。' },
  { path: 'countdown.escalation', label: '渐进升级梯度（JSON）', type: 'json', group: 'countdown', advanced: true,
    help: '如 [{"atMs":15000,"priority":"P3","sound":"none"}, ...]。' },

  // ── 模块协同与 OBS 事件 ──
  { path: 'integration.autoCueOnAirStart', label: '上屏时自动投递「回放中」', type: 'boolean', group: 'integration',
    help: 'air:start → 常驻提示给解说与导播。' },
  { path: 'integration.autoCueOnAirEnding', label: '结束前自动投递「准备接话」', type: 'boolean', group: 'integration',
    help: 'air:ending → P1 提示给解说。' },
  { path: 'integration.autoCueOnAirEnded', label: '结束时自动投递「可回直播」', type: 'boolean', group: 'integration',
    help: 'air:ended → P2 提示给导播。' },
  { path: 'integration.autoCueOnError', label: '回放出错时自动投递 P0 告警', type: 'boolean', group: 'integration', advanced: true },
  { path: 'obsEvents.subscribe', label: '订阅的 OBS 事件列表', type: 'list', group: 'integration', advanced: true, wide: true,
    help: '至少保留 SceneTransitionStarted / SceneTransitionEnded / CurrentProgramSceneChanged / InputMuteStateChanged。' },
  { path: 'obsEvents.transitionAlerts', label: '外部转场大提醒规则（JSON）', type: 'json', group: 'integration', advanced: true,
    help: '仅对外部手动触发的 OBS 转场弹出提醒（我方宏自动过滤）。' },

  // ── 服务、端口与安全 ──
  { path: 'server.host', label: '监听地址', type: 'string', group: 'server',
    help: '0.0.0.0 允许局域网设备（解说端 / 手机）访问；127.0.0.1 仅本机。' },
  { path: 'server.identity', label: '本机标识', type: 'string', group: 'server',
    placeholder: '如 obs-machine / main-console', help: '写入日志，多机部署时用于区分来源。' },
  { path: 'server.overlayPort', label: 'Overlay 端口', type: 'port', group: 'server', restart: true,
    help: '默认 3000，修改后需重启进程。' },
  { path: 'server.controlPort', label: 'Control 端口', type: 'port', group: 'server', restart: true,
    help: '默认 3001（不得与 Overlay 端口相同），修改后需重启进程。' },
  { path: 'server.allowPublicOutputs', label: '允许外网访问 OBS 输出源', type: 'boolean', group: 'server', wide: true,
    help: '默认关闭（仅内网可访问 /render、/assets、/media）。建议在「后台密码设置」页操作。' },
  { path: 'server.adminPasswordHash', label: '后台密码散列（scrypt）', type: 'password', group: 'server', sensitive: true, advanced: true, wide: true,
    placeholder: '留空 = 局域网信任模式（不鉴权）',
    help: '⚠️ 请勿在此直接填写明文密码！请使用下方「后台密码设置」页或 tools/set-admin-password.mjs 生成。' },

  // ── 媒体库 ──
  { path: 'media.maxFileSizeMB', label: '单图上传上限', type: 'number', group: 'media', min: 1, max: 200, step: 1, unit: 'MB' },
  { path: 'media.generateThumbnails', label: '自动生成缩略图', type: 'boolean', group: 'media' },
  { path: 'media.scanOnBoot', label: '启动时扫描媒体目录', type: 'boolean', group: 'media' },
  { path: 'media.watchDir', label: '监视目录自动索引', type: 'boolean', group: 'media',
    help: '直接往 media/ 放图即可自动入库。' },
  { path: 'media.thumbnailWidth', label: '缩略图宽度', type: 'number', group: 'media', min: 64, max: 1024, step: 16, unit: 'px', advanced: true },
  { path: 'media.allowedTypes', label: '允许的图片格式', type: 'list', group: 'media', advanced: true, wide: true,
    help: '仅接受静态位图（PNG / JPG / WebP / GIF），SVG 及非图片类型由服务端强制拦截。' },
  { path: 'media.derivatives', label: '多分辨率派生规格（JSON）', type: 'json', group: 'media', advanced: true,
    help: '如 [{"name":"1x","width":480},{"name":"2x","width":960}]。' },

  // ── 数据与模板目录 ──
  { path: 'templates.hotReload', label: '模板热重载', type: 'boolean', group: 'data',
    help: '模板文件变更后仅推送受影响模板，不整页刷新、不黑屏。' },
  { path: 'templates.validateOnLoad', label: '加载模板时校验 Schema', type: 'boolean', group: 'data',
    help: '非法模板拒绝加载并保留上一可用版本。' },
  { path: 'entities.autoBackup', label: '保存实体库前自动备份', type: 'boolean', group: 'data',
    help: '写盘前将上一份复制为 .bak。' },
  { path: 'entities.file', label: '实体库文件路径', type: 'string', group: 'data', restart: true, advanced: true,
    help: '相对项目根目录；选手 / 队伍 / 解说 / 赞助商数据文件。' },
  { path: 'media.dir', label: '媒体库目录', type: 'string', group: 'data', restart: true, advanced: true,
    help: '相对项目根目录，禁止指向项目外。' },
  { path: 'templates.builtinDir', label: '内置模板目录', type: 'string', group: 'data', restart: true, advanced: true },
  { path: 'templates.customDir', label: '自定义模板目录', type: 'string', group: 'data', restart: true, advanced: true,
    help: '同名模板可覆盖内置版本。' },

  // ── 日志 ──
  { path: 'logging.level', label: '日志输出级别', type: 'select', group: 'logging',
    options: ['debug', 'info', 'warn', 'error'],
    optionLabels: { debug: 'debug（详细调试）', info: 'info（标准 · 默认）', warn: 'warn（仅告警与错误）', error: 'error（仅错误）' } },
  { path: 'logging.retainDays', label: '日志保留天数', type: 'number', group: 'logging', min: 1, max: 365, step: 1, unit: '天' },
];

// ─────────────────────────────────────────────────────────────
// 工具
// ─────────────────────────────────────────────────────────────

/** 深合并（b 覆盖 a；数组整体替换而非拼接） */
export function deepMerge(a, b) {
  if (Array.isArray(b)) return b.slice();
  if (b === null || typeof b !== 'object') return b === undefined ? a : b;
  const out = Array.isArray(a) ? a.slice() : { ...(a && typeof a === 'object' ? a : {}) };
  for (const k of Object.keys(b)) out[k] = deepMerge(out[k], b[k]);
  return out;
}

/** 按点分路径取值 */
export function getPath(obj, path) {
  return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

/** 按点分路径写值（自动创建中间对象） */
export function setPath(obj, path, value) {
  const keys = path.split('.');
  let cur = obj;
  for (let i = 0; i < keys.length - 1; i++) {
    if (cur[keys[i]] == null || typeof cur[keys[i]] !== 'object') cur[keys[i]] = {};
    cur = cur[keys[i]];
  }
  cur[keys[keys.length - 1]] = value;
  return obj;
}

/** 按点分路径删除键 */
export function deletePath(obj, path) {
  const keys = path.split('.');
  let cur = obj;
  for (let i = 0; i < keys.length - 1; i++) {
    cur = cur?.[keys[i]];
    if (!cur) return obj;
  }
  delete cur[keys[keys.length - 1]];
  return obj;
}

/**
 * **自由结构**路径 —— 这些节点的键由用户自定义，必须整份拷贝，
 * 绝不能按默认值的形状递归裁剪。两个来源：
 *
 *   ① schema 里声明为 `json` 的字段；
 *   ② DEFAULT_CONFIG 里值为**空对象 `{}`** 的节点 —— 空对象表达的语义是
 *      「这里是个自由容器」，而不是「这里一个键都没有」。
 *
 * 踩过的坑：`cue.templates` 的默认值是 `{}`，按形状递归会得到 0 个键，
 * 于是用户新增的话术模板 T20 在保存时被静默丢弃（内存与磁盘都变回 `{}`）。
 * `transitions.sceneOverrides` 有默认键，但用户新增的场景同样会被丢掉。
 */
const JSON_LEAF_PATHS = (() => {
  const set = new Set(FIELD_SCHEMA.filter((f) => f.type === 'json').map((f) => f.path));
  const collect = (node, prefix) => {
    for (const [k, v] of Object.entries(node || {})) {
      const path = prefix ? `${prefix}.${k}` : k;
      if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
        if (Object.keys(v).length === 0) set.add(path);   // 空对象 = 自由容器
        else collect(v, path);
      }
    }
  };
  collect(DEFAULT_CONFIG, '');
  return set;
})();

/**
 * 按 DEFAULT_CONFIG 的**形状**裁剪配置 —— 丢弃未知的脏字段，但保留所有结构性节点。
 *
 * 两类节点整份拷贝而非递归：
 *   ① schema 里声明为 `json` 的自由结构（键由用户自定义）
 *   ② 数组（内容由各自的校验规则把关）
 *
 * ⚠️ 早两版分别踩过：先是只保留 FIELD_SCHEMA 登记过的字段，把 `version` /
 * `templates` / `entities` / `animations` / `credits` / `integration` / `obsEvents`
 * 这些整节删掉；改成按形状裁剪后，又把自由结构的自定义键吃掉。
 *
 * @param {object} cfg 待裁剪的配置
 * @param {object} [shape] 形状模板，默认 DEFAULT_CONFIG
 */
export function extractKnownFields(cfg, shape = DEFAULT_CONFIG) {
  const out = {};
  walk(cfg, shape, out, '');
  return out;

  function walk(src, shp, dst, prefix) {
    if (shp === null || typeof shp !== 'object' || Array.isArray(shp)) return;

    for (const k of Object.keys(shp)) {
      const sv = src?.[k];
      if (sv === undefined) continue;
      const path = prefix ? `${prefix}.${k}` : k;
      const expected = shp[k];

      // ① 自由结构（json 字段）：整份深拷贝，保留用户的任意键
      if (JSON_LEAF_PATHS.has(path)) {
        dst[k] = sv === null || typeof sv !== 'object' ? sv : structuredClone(sv);
        continue;
      }

      if (expected !== null && typeof expected === 'object' && !Array.isArray(expected)) {
        if (sv !== null && typeof sv === 'object' && !Array.isArray(sv)) {
          dst[k] = {};
          walk(sv, expected, dst[k], path);
        }
      } else {
        // ② 数组与原始值：整体接收
        dst[k] = Array.isArray(sv) ? structuredClone(sv) : sv;
      }
    }
  }
}

/** 供测试与排障：列出被视为自由结构的路径 */
export function jsonLeafPaths() { return [...JSON_LEAF_PATHS]; }

/**
 * 校验配置，返回 { path: message }。空对象 = 通过。
 * 需求：A-REQ-215 / B-REQ-305 —— 非法时必须指明**字段路径**。
 */
/**
 * 文件系统路径类字段。这些值最终会进入 fs 操作或日志，
 * 必须排除控制字符与 shell 元字符，避免被塞进命令或越界访问。
 */
const PATH_FIELDS = new Set([
  'entities.file',
  'templates.builtinDir',
  'templates.customDir',
  'media.dir',
]);

export function validateConfig(cfg) {
  const errors = {};

  for (const f of FIELD_SCHEMA) {
    const v = getPath(cfg, f.path);

    if (v === undefined) continue; // 缺失走默认值，不算错

    switch (f.type) {
      case 'string':
      case 'textarea':
      case 'url':
        if (typeof v !== 'string') errors[f.path] = '必须是字符串';
        break;

      case 'password':
        if (typeof v !== 'string') errors[f.path] = '必须是字符串';
        break;

      case 'number':
      case 'ms':
      case 'port': {
        const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
        if (typeof n !== 'number' || !Number.isFinite(n)) { errors[f.path] = '必须是数字'; break; }
        if (f.type === 'port' && (!Number.isInteger(n) || n < 1 || n > 65535)) { errors[f.path] = '端口必须是 1-65535 的整数'; break; }
        if (f.min !== undefined && n < f.min) { errors[f.path] = `不能小于 ${f.min}`; break; }
        if (f.max !== undefined && n > f.max) { errors[f.path] = `不能大于 ${f.max}`; break; }
        if (f.type === 'ms' && n < 0) { errors[f.path] = '时长不能为负'; break; }
        break;
      }

      case 'boolean':
        if (typeof v !== 'boolean') errors[f.path] = '必须是 true / false';
        break;

      case 'select':
        if (!f.options?.includes(v)) errors[f.path] = `必须是 ${(f.options || []).join(' / ')} 之一`;
        break;

      case 'color':
        if (typeof v !== 'string' || !/^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(v)) errors[f.path] = '必须是十六进制颜色，如 #d9d9d9';
        break;

      case 'list':
        if (typeof v === 'string') break;                      // 允许 "a,b,c" 形式，落盘前会归一化
        if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) errors[f.path] = '必须是字符串数组';
        break;

      case 'list-number':
        if (typeof v === 'string') {
          if (v.trim() && v.split(',').some((x) => x.trim() === '' || !Number.isFinite(Number(x.trim())))) {
            errors[f.path] = '必须是逗号分隔的数字';
          }
          break;
        }
        if (!Array.isArray(v) || v.some((x) => typeof x !== 'number' || !Number.isFinite(x))) errors[f.path] = '必须是数字数组';
        break;

      case 'json':
        if (typeof v === 'string') {
          if (v.trim() === '') break;
          try { JSON.parse(v); } catch (e) { errors[f.path] = `JSON 解析失败：${e.message}`; }
          break;
        }
        if (v !== null && typeof v !== 'object') errors[f.path] = '必须是对象或数组';
        break;

      default:
        break;
    }

    // URL 类字段：允许留空（表示未配置），非空时须是 http(s)://
    if ((f.type === 'url' || f.path.endsWith('.url')) && typeof v === 'string' && v.trim() !== '') {
      if (!/^https?:\/\/.+/i.test(v.trim())) errors[f.path] = '必须是 http:// 或 https:// 开头的完整地址';
    }

    // 路径字段：禁止控制字符与 shell 元字符（防命令注入 / 路径越界）
    if (PATH_FIELDS.has(f.path) && typeof v === 'string') {
      if (/[\u0000-\u001f\u007f]/.test(v)) errors[f.path] = '路径不能包含控制字符';
      else if (/[`$&|;<>"']/.test(v)) errors[f.path] = '路径不能包含 ` $ & | ; < > " \' 等字符';
    }
  }

  // ── 跨字段一致性 ──
  const min = getPath(cfg, 'clip.minLookbackMs');
  const max = getPath(cfg, 'clip.maxLookbackMs');
  const def = getPath(cfg, 'clip.defaultLookbackMs');
  if (typeof min === 'number' && typeof max === 'number' && min > max) {
    errors['clip.minLookbackMs'] = '下限不能大于上限（clip.maxLookbackMs）';
  }
  if (typeof def === 'number' && typeof max === 'number' && def > max) {
    errors['clip.defaultLookbackMs'] = '默认回溯量不能超过 clip.maxLookbackMs';
  }

  const ol = getPath(cfg, 'server.overlayPort');
  const cl = getPath(cfg, 'server.controlPort');
  if (typeof ol === 'number' && typeof cl === 'number' && ol === cl) {
    errors['server.controlPort'] = 'Control 端口不能与 Overlay 端口相同';
  }


  return errors;
}

/**
 * 归一化：把设置页传来的字符串形式（如 "1,2,3"）转成落盘形式。
 * 只在通过 validateConfig 之后调用。
 */
export function normalizeConfig(cfg) {
  for (const f of FIELD_SCHEMA) {
    const v = getPath(cfg, f.path);
    if (v === undefined) continue;

    /**
     * 字符串一律去掉首尾空白。
     *
     * 这条不是洁癖：设置页里手输 `0.0.0.0 `（尾随一个空格）会让
     * `server.listen()` 抛 ENOTFOUND: getaddrinfo ENOTFOUND '0.0.0.0 '，
     * 整个服务直接起不来 —— 而界面上完全看不出问题。
     * 密码/令牌**不**做 trim（首尾空格可能是密码的一部分）。
     */
    if ((f.type === 'string' || f.type === 'url' || f.type === 'textarea') && typeof v === 'string') {
      setPath(cfg, f.path, v.trim());
    }

    if (f.type === 'list' && typeof v === 'string') {
      setPath(cfg, f.path, v.split(',').map((s) => s.trim()).filter(Boolean));
    } else if (f.type === 'list-number' && typeof v === 'string') {
      setPath(cfg, f.path, v.split(',').map((s) => Number(s.trim())).filter((n) => Number.isFinite(n)));
    } else if (f.type === 'json' && typeof v === 'string') {
      setPath(cfg, f.path, v.trim() === '' ? {} : JSON.parse(v));
    } else if ((f.type === 'number' || f.type === 'ms' || f.type === 'port') && typeof v === 'string' && v.trim() !== '') {
      setPath(cfg, f.path, Number(v));
    }
  }
  return cfg;
}

/** schema 中标记为需重连的字段路径 */
export const RESTART_PATHS = FIELD_SCHEMA.filter((f) => f.restart).map((f) => f.path);
/** 敏感字段路径（不写日志、读出时掩码） */
export const SENSITIVE_PATHS = FIELD_SCHEMA.filter((f) => f.sensitive).map((f) => f.path);
