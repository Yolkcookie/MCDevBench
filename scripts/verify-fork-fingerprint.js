#!/usr/bin/env node
'use strict';

/**
 * 构建期魔改版指纹隔离强制校验闸门：
 * 1. 检查 package.json 的 publisher / repository 与 src/config/forkIdentity.ts 是否严格绑定；
 *    若后来人魔改版本修改了 publisher 或仓库却未更新 FORK_EDITION_ID / FORK_FINGERPRINT_SECRET，立即拒绝构建！
 * 2. 检查 C++ 原生工具链（native/mcdevtool 与 native/netherlink）中的魔改指纹段常量是否与当前
 *    computeEditionSegment() 派生的 8 字符指纹段完全一致，确保 TS 宿主与 C++ CLI 解析零偏差。
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const forkIdentitySrc = fs.readFileSync(path.join(ROOT, 'src', 'config', 'forkIdentity.ts'), 'utf8');

function extractConst(name) {
    const re = new RegExp(`export\\s+const\\s+${name}\\s*=\\s*'([^']*)'`);
    const m = re.exec(forkIdentitySrc);
    if (!m) {
        throw new Error(`无法在 src/config/forkIdentity.ts 中解析常量 ${name}`);
    }
    return m[1];
}

const editionId = extractConst('FORK_EDITION_ID').trim();
const secret = extractConst('FORK_FINGERPRINT_SECRET').trim();
const boundPublisher = extractConst('FORK_BOUND_PUBLISHER').trim();
const boundRepoSlug = extractConst('FORK_BOUND_REPO_SLUG').trim();
const schemePrefix = extractConst('FINGERPRINT_SCHEME_PREFIX').trim();

if (!editionId || !secret || editionId.includes('|')) {
    console.error('[verify-fork-fingerprint] 错误：FORK_EDITION_ID 与 FORK_FINGERPRINT_SECRET 不能为空，且不能包含 "|"。');
    process.exit(1);
}

const pkgPublisher = String(pkg.publisher || '').trim();
const pkgRepoUrl = String((pkg.repository && pkg.repository.url) || pkg.repository || '').trim();

const UPSTREAM_EDITION_ID = 'MCDevBench-' + 'Yolkcookie';
const UPSTREAM_SECRET = 'Yolkcookie::' + 'MCDevBench::EditionFingerprintSecret::v2';
const UPSTREAM_PUBLISHER = 'Yolkcookie';
const UPSTREAM_REPO_SLUG = 'Yolkcookie/' + 'MCDevBench';

const isForkedIdentity =
    pkgPublisher.toLowerCase() !== UPSTREAM_PUBLISHER.toLowerCase() ||
    !pkgRepoUrl.toLowerCase().includes(UPSTREAM_REPO_SLUG.toLowerCase());
const stillUsingUpstreamFingerprint =
    editionId === UPSTREAM_EDITION_ID || secret === UPSTREAM_SECRET;
const bindingMismatch =
    pkgPublisher.toLowerCase() !== boundPublisher.toLowerCase() ||
    (boundRepoSlug && !pkgRepoUrl.toLowerCase().includes(boundRepoSlug.toLowerCase()));

if ((isForkedIdentity && stillUsingUpstreamFingerprint) || bindingMismatch) {
    console.error(
        '\n[verify-fork-fingerprint] 魔改版指纹隔离校验失败！\n' +
            `  当前 package.json publisher="${pkgPublisher}", repository="${pkgRepoUrl}"\n` +
            `  当前 forkIdentity.ts FORK_EDITION_ID="${editionId}", FORK_BOUND_PUBLISHER="${boundPublisher}"\n` +
            '  强制要求：任何衍生魔改版本必须更新 src/config/forkIdentity.ts 中的 FORK_EDITION_ID、FORK_FINGERPRINT_SECRET、FORK_BOUND_PUBLISHER 与 FORK_BOUND_REPO_SLUG，防止与原版或其他魔改版的配置数据互相覆盖冲突！\n'
    );
    process.exit(1);
}

const expectedSegment = crypto
    .createHmac('sha256', secret)
    .update(`EDITION-SEG|${schemePrefix}|${editionId}`, 'utf8')
    .digest()
    .subarray(0, 6)
    .toString('base64url');

const cppTargets = [
    path.join(ROOT, 'native', 'mcdevtool', 'tools', 'mcdk', 'src', 'plugin_host', 'declarations.cpp'),
    path.join(ROOT, 'native', 'netherlink', 'src', 'host', 'core', 'src', 'mcdev_project.cpp'),
];

for (const cppFile of cppTargets) {
    if (!fs.existsSync(cppFile)) {
        continue;
    }
    const cppText = fs.readFileSync(cppFile, 'utf8');
    const m = /kCurrentEditionSegment\s*=\s*"([^"]+)"/.exec(cppText);
    if (!m) {
        console.error(
            `[verify-fork-fingerprint] 缺少 C++ 魔改指纹段常量 kCurrentEditionSegment: ${path.relative(ROOT, cppFile)}\n` +
                `  期望值: "${expectedSegment}"`
        );
        process.exit(1);
    }
    if (m[1] !== expectedSegment) {
        console.error(
            `[verify-fork-fingerprint] C++ 魔改指纹段与 forkIdentity.ts 不一致: ${path.relative(ROOT, cppFile)}\n` +
                `  C++ 当前值: "${m[1]}"\n` +
                `  期望同步值: "${expectedSegment}"`
        );
        process.exit(1);
    }
}

if (process.argv.includes('--print-segment')) {
    console.log(expectedSegment);
}
