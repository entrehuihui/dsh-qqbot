import { QQBot } from '@tencent-connect/qqbot-nodejs';
import { SessionManager } from '../session/index.js';
import { handleInbound, createOutboundHandler } from '../transport/index.js';
import { parseStreamFrame } from '../transport/events.js';
import { buildUserAgent } from '../shared/index.js';
import { setupMiddlewares } from './middleware-setup.js';
import { registerQQMediaTools } from '../tools/qq-media.js';
import { registerQQCardTools } from '../tools/qq-card.js';
import { registerInteractionHandler } from './interaction.js';
import { UserQuestionsFeature } from '../features/user-questions.js';
import { startMediaCleanup } from '../media/media-cleaner.js';
import { ensureVisionInputModal, registerDescribeImageTool } from '../media/vision-tool.js';
const WATCHDOG_INTERVAL_MS = 30_000;
const WATCHDOG_OFFLINE_GRACE_MS = 60_000;
const WEBSOCKET_OPEN = 1;
export async function bootstrapGateway(ctx, agents, config, logger) {
    const manager = new SessionManager(ctx, agents, config, logger);
    // ── 初始化 QQ Bot SDK ──
    const userAgent = buildUserAgent();
    const bot = new QQBot({
        appId: config.appId,
        appSecret: config.appSecret,
        transport: 'websocket',
        baseUrl: process.env.QQBOT_BASE_URL?.replace(/\/+$/, '') || 'https://api.bot.qq.com',
        tokenBaseUrl: process.env.QQBOT_TOKEN_BASE_URL?.replace(/\/+$/, '') || 'https://api.bot.qq.com',
        userAgent,
        logger,
    });
    logger.info(`QQBot SDK initialized (UA: ${userAgent})`);
    // ── 中间件链 ──
    setupMiddlewares(bot, config, manager, logger);
    // ── 注入 QQ 媒体发送工具（供 Agent 直接发图/视频/语音/文件）──
    registerQQMediaTools(ctx, manager, bot, logger);
    registerQQCardTools(ctx, manager, bot, logger);
    // ── 入站：经过中间件链后的消息交给 dsh agent ──
    // 提问 Provider（userQuestions）在消息与交互事件之前创建，供两者分流查询
    const userQuestions = new UserQuestionsFeature(ctx, manager, bot, config, logger);
    bot.on('message', async (mCtx) => {
        const msg = mCtx.message;
        if (config.debug) {
            logger.debug(`← message (post-middleware): ${JSON.stringify(msg, null, 2).slice(0, 500)}`);
        }
        await handleInbound(msg, manager, config, logger, mCtx.state, userQuestions);
    });
    // ── 交互事件：按钮点击 → Agent（提问按钮先分流，未命中按 busySend 投递） ──
    registerInteractionHandler(bot, manager, logger, userQuestions, config);
    // ── 出站：dsh session/event → QQ 消息 ──
    // 获取 tools 服务（工具结果结构化展示，参考 dsh-TUI presentResult），可选
    let toolsRegistry;
    try {
        toolsRegistry = ctx.get('tools');
    }
    catch {
        toolsRegistry = undefined;
    }
    // 发送适配器：将 QQBot 实例适配为 QQBotSender（openStream 参数形态不同）
    const sender = {
        sendMarkdown: (target, content) => bot.sendMarkdown(target, content),
        openStream: (target) => bot.openStream({
            target: {
                scope: target.scope,
                targetId: target.targetId,
                msgId: target.msgId,
            },
        }),
    };
    const outbound = createOutboundHandler(manager, sender, config, logger, toolsRegistry);
    ctx
        .on('session/event', outbound.routeSessionEvent);
    // ── 出站流式：agent/assistant-stream → 流式帧路由 ──
    // 实时流式走瞬态 agent/assistant-stream（chunk 不进 session log）。
    // 该事件按 agent 作用域派发，根作用域监听器不带 global 会被过滤（同
    // approval/request），帧到达后自行按 agent.id 路由，非 QQ 会话在 router 内忽略。
    ctx
        .on('agent/assistant-stream', (payload) => {
        const parsed = parseStreamFrame(payload);
        if (parsed !== undefined)
            outbound.routeStreamFrame(parsed.agentId, parsed.delta);
    }, { global: true });
    bot.on('error', (err) => {
        logger.error(`bot error: ${err instanceof Error ? err.message : String(err)}`);
    });
    bot.on('ready', () => {
        console.log(`[im-qqbot] Bot ready! appId=${config.appId}`);
    });
    // ── 富媒体过期清理 ──
    if (config.media.enabled) {
        startMediaCleanup(ctx, config.media.ttlHours, logger);
    }
    // ── 视觉工具注册（qqbot_describe_image，复用 dsh llm + attachments） ──
    ensureVisionInputModal(config.vision, logger);
    registerDescribeImageTool(ctx, config.vision, logger);
    // ── 生命周期 ──
    ctx
        .effect(() => {
        let disposed = false;
        let restarting = false;
        let offlineSince = 0;
        let startPromise = Promise.resolve();
        const isOnline = () => {
            const gateway = bot.gateway;
            return gateway?.currentWs?.readyState === WEBSOCKET_OPEN;
        };
        const startBot = () => {
            logger.info(`Starting bot (appId=${config.appId})`);
            startPromise = bot.start().catch((err) => {
                logger.error(`Bot start failed: ${err instanceof Error ? err.message : String(err)}`);
            });
        };
        const restartBot = async () => {
            if (disposed || restarting)
                return;
            restarting = true;
            offlineSince = 0;
            logger.warn('QQ Bot offline, restarting gateway...');
            console.log('[im-qqbot] Watchdog: QQ Bot offline, restarting gateway...');
            bot.stop();
            await startPromise.catch(() => { });
            if (!disposed)
                startBot();
            restarting = false;
        };
        startBot();
        const watchdog = setInterval(() => {
            if (disposed || restarting)
                return;
            if (isOnline()) {
                offlineSince = 0;
                return;
            }
            if (!offlineSince)
                offlineSince = Date.now();
            if (Date.now() - offlineSince >= WATCHDOG_OFFLINE_GRACE_MS) {
                void restartBot();
            }
        }, WATCHDOG_INTERVAL_MS);
        return async () => {
            disposed = true;
            clearInterval(watchdog);
            logger.info('Shutting down');
            await manager.disposeAll();
            bot.stop();
            await startPromise.catch(() => { });
        };
    }, 'im-qqbot.lifecycle');
}
//# sourceMappingURL=bootstrap.js.map