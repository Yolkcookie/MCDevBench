import * as assert from 'node:assert/strict';
import test from 'node:test';
import {
    appendPathAndQueryToExternalBase,
    buildViewportConnectSrcCsp,
    httpUriToWebSocketBaseUrl,
    isRemoteNameActive,
} from './remoteUri';

test('isRemoteNameActive detects active VS Code remote environments', () => {
    assert.equal(isRemoteNameActive(undefined), false);
    assert.equal(isRemoteNameActive(''), false);
    assert.equal(isRemoteNameActive('   '), false);
    assert.equal(isRemoteNameActive('ssh-remote'), true);
    assert.equal(isRemoteNameActive('tunnel'), true);
});

test('httpUriToWebSocketBaseUrl maps http/https schemes and strips trailing slashes', () => {
    assert.equal(httpUriToWebSocketBaseUrl('http://127.0.0.1:51234/'), 'ws://127.0.0.1:51234');
    assert.equal(httpUriToWebSocketBaseUrl('http://localhost:60123///'), 'ws://localhost:60123');
    assert.equal(
        httpUriToWebSocketBaseUrl('https://abc-51234.devtunnels.ms/base/'),
        'wss://abc-51234.devtunnels.ms/base'
    );
});

test('appendPathAndQueryToExternalBase preserves path prefixes and unescaped query tokens', () => {
    const out = appendPathAndQueryToExternalBase(
        'http://localhost:55100/',
        '/popout',
        'session=netherlink-emu&token=ab12cd34'
    );
    assert.equal(out, 'http://localhost:55100/popout?session=netherlink-emu&token=ab12cd34');

    const withPrefix = appendPathAndQueryToExternalBase(
        'https://tunnel.example.com/ports/4000/?tunnelAuth=1',
        '/popout',
        'session=s1&token=t1'
    );
    assert.equal(
        withPrefix,
        'https://tunnel.example.com/ports/4000/popout?tunnelAuth=1&session=s1&token=t1'
    );
});

test('buildViewportConnectSrcCsp includes local loopback and remote tunnel origins', () => {
    const localCsp = buildViewportConnectSrcCsp(false);
    assert.equal(localCsp, 'ws://127.0.0.1:* ws://localhost:*');

    const remoteCsp = buildViewportConnectSrcCsp(true, 'ws://100.64.0.2:49111');
    assert.ok(remoteCsp.includes('ws://127.0.0.1:*'));
    assert.ok(remoteCsp.includes('ws://localhost:*'));
    assert.ok(remoteCsp.includes('wss://*'));
    assert.ok(remoteCsp.includes('ws://100.64.0.2:49111'));
});
