import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

/**
 * ============================================================================
 * 【衍生魔改版强制防冲突规范 / MANDATORY FORK ISOLATION REQUIREMENT】
 * ============================================================================
 * 本扩展在 `.mcdev.json` 与 VS Code 全局 `settings.json` ("mcdev-bench") 中采用
 * 以加密版本指纹为键名的隔离存储结构：
 *   "mcfp2.<editionSegment>.<versionPayload>.<mac>": { ...配置数据 }
 *
 * 任何衍生魔改（Fork）版本在修改发布者（publisher）、仓库归属或独立分发前，
 * 【必须】同步修改下方全部四项身份常量（并运行构建脚本同步 C++ 端 editionSegment）：
 *   1. FORK_EDITION_ID         —— 改为你自己的唯一魔改版标识（不可沿用上游值）
 *   2. FORK_FINGERPRINT_SECRET —— 改为你自己的专属签名密钥（不可沿用上游值）
 *   3. FORK_BOUND_PUBLISHER    —— 改为与你 package.json 中一致的 publisher
 *   4. FORK_BOUND_REPO_SLUG    —— 改为与你 package.json repository 一致的 owner/repo
 *
 * 构建与运行时均会执行绑定自检：若 package.json 的 publisher 或仓库已变更而魔改指纹段未更新，
 * 编译与测试将直接报错中止，严防不同魔改版之间互相覆盖或损坏用户配置数据。
 * ============================================================================
 */

/** 当前魔改版唯一身份标识（衍生魔改时必须更改） */
export const FORK_EDITION_ID = 'MCDevBench-Yolkcookie';

/** 当前魔改版指纹加密与 HMAC 防伪主密钥（衍生魔改时必须更改） */
export const FORK_FINGERPRINT_SECRET = 'Yolkcookie::MCDevBench::EditionFingerprintSecret::v2';

/** 与当前魔改版指纹绑定的 package.json publisher（衍生魔改时必须同步更新） */
export const FORK_BOUND_PUBLISHER = 'Yolkcookie';

/** 与当前魔改版指纹绑定的 GitHub owner/repo 标识（衍生魔改时必须同步更新） */
export const FORK_BOUND_REPO_SLUG = 'Yolkcookie/MCDevBench';

/** 第二代嵌套指纹协议前缀（区别于旧版 v0.2.4 废弃的 mcfp1 扁平指纹） */
export const FINGERPRINT_SCHEME_PREFIX = 'mcfp2';

/** 魔改版本指纹段字节长度（6 字节 = 8 位无填充 Base64URL 字符） */
export const EDITION_SEGMENT_BYTES = 6;

const UPSTREAM_DEFAULT_EDITION_ID = 'MCDevBench-' + 'Yolkcookie';
const UPSTREAM_DEFAULT_SECRET = 'Yolkcookie::' + 'MCDevBench::EditionFingerprintSecret::v2';
const UPSTREAM_DEFAULT_PUBLISHER = 'Yolkcookie';
const UPSTREAM_DEFAULT_REPO_SLUG = 'Yolkcookie/' + 'MCDevBench';

/**
 * 根据魔改版标识与密钥派生固定 8 字符的「魔改版本指纹段」。
 */
export function computeEditionSegment(
    editionId = FORK_EDITION_ID,
    secret = FORK_FINGERPRINT_SECRET
): string {
    if (!editionId.trim() || !secret.trim()) {
        throw new Error('FORK_EDITION_ID 与 FORK_FINGERPRINT_SECRET 不能为空');
    }
    return crypto
        .createHmac('sha256', secret)
        .update(`EDITION-SEG|${FINGERPRINT_SCHEME_PREFIX}|${editionId}`, 'utf8')
        .digest()
        .subarray(0, EDITION_SEGMENT_BYTES)
        .toString('base64url');
}

/** 当前魔改版的固定 8 字符魔改指纹段 */
export const CURRENT_EDITION_SEGMENT = computeEditionSegment();

export interface ForkIdentityAssertionInput {
    readonly publisher?: string;
    readonly repositoryUrl?: string;
    readonly editionId?: string;
    readonly secret?: string;
    readonly boundPublisher?: string;
    readonly boundRepoSlug?: string;
}

/**
 * 校验衍生魔改版是否已按强制规范更新了魔改版指纹段。
 * 若检测到 publisher 或仓库已偏离上游，但仍沿用上游默认魔改标识或密钥，立即抛出错误阻断。
 */
export function assertForkFingerprintIsolation(input?: ForkIdentityAssertionInput): void {
    const editionId = (input?.editionId ?? FORK_EDITION_ID).trim();
    const secret = (input?.secret ?? FORK_FINGERPRINT_SECRET).trim();
    const boundPublisher = (input?.boundPublisher ?? FORK_BOUND_PUBLISHER).trim();
    const boundRepoSlug = (input?.boundRepoSlug ?? FORK_BOUND_REPO_SLUG).trim();

    if (!editionId || !secret || editionId.includes('|')) {
        throw new Error(
            '[MCDevBench] 非法的魔改版指纹配置：FORK_EDITION_ID 与 FORK_FINGERPRINT_SECRET 不能为空，且 FORK_EDITION_ID 不能包含 "|" 字符。'
        );
    }

    let pkgPublisher = input?.publisher;
    let pkgRepoUrl = input?.repositoryUrl;
    if (pkgPublisher === undefined && pkgRepoUrl === undefined) {
        try {
            const pkgPath = path.resolve(__dirname, '..', '..', 'package.json');
            const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
                publisher?: string;
                repository?: string | { url?: string };
            };
            pkgPublisher = typeof pkg.publisher === 'string' ? pkg.publisher : '';
            pkgRepoUrl =
                typeof pkg.repository === 'string'
                    ? pkg.repository
                    : typeof pkg.repository?.url === 'string'
                      ? pkg.repository.url
                      : '';
        } catch {
            return;
        }
    }

    const normPub = (pkgPublisher || '').trim().toLowerCase();
    const normBoundPub = boundPublisher.toLowerCase();
    const normRepo = (pkgRepoUrl || '').trim().toLowerCase();
    const normBoundSlug = boundRepoSlug.toLowerCase();

    const publisherChangedFromBound = Boolean(normPub && normPub !== normBoundPub);
    const repoChangedFromBound = Boolean(normRepo && normBoundSlug && !normRepo.includes(normBoundSlug));
    const isModifiedFromUpstreamIdentity =
        (Boolean(normPub) && normPub !== UPSTREAM_DEFAULT_PUBLISHER.toLowerCase()) ||
        (Boolean(normRepo) && !normRepo.includes(UPSTREAM_DEFAULT_REPO_SLUG.toLowerCase()));

    const stillUsingUpstreamFingerprint =
        editionId === UPSTREAM_DEFAULT_EDITION_ID || secret === UPSTREAM_DEFAULT_SECRET;

    if ((isModifiedFromUpstreamIdentity && stillUsingUpstreamFingerprint) || publisherChangedFromBound || repoChangedFromBound) {
        throw new Error(
            '[ForkFingerprintIsolationError] 检测到衍生魔改版本已更改 package.json 的 publisher 或 repository，' +
                '但未完整更新 src/config/forkIdentity.ts 中的魔改版指纹段（FORK_EDITION_ID / FORK_FINGERPRINT_SECRET / FORK_BOUND_PUBLISHER / FORK_BOUND_REPO_SLUG）！' +
                '为防止不同魔改版的数据互相覆盖或冲突，请立即更换专属魔改指纹段后再编译发布。'
        );
    }
}
