import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildMcpClientConfigJson } from './mcpDeployCore';

test('buildMcpClientConfigJson embeds default localhost:19133 endpoint args inside copied bridge config', () => {
    const generic = JSON.parse(
        buildMcpClientConfigJson({
            bridgeInstalled: true,
            bridgeExePath: 'C:\\Users\\Dev\\AppData\\Local\\MCDevBench\\mcp\\bridge\\mcdk_stdio_bridge.exe',
            forVscodeWorkspace: false,
        })
    );

    assert.equal(
        generic.mcpServers.mcdb_bridge.command,
        'C:/Users/Dev/AppData/Local/MCDevBench/mcp/bridge/mcdk_stdio_bridge.exe'
    );
    assert.deepEqual(generic.mcpServers.mcdb_bridge.args, ['--host', 'localhost', '--port', '19133']);
    assert.equal(generic.mcpServers.mcdb_assistant, undefined);

    const workspaceCfg = JSON.parse(
        buildMcpClientConfigJson({
            bridgeInstalled: true,
            bridgeExePath: 'C:\\MCDevBench\\mcp\\bridge\\mcdk_stdio_bridge.exe',
            serverHost: '127.0.0.1',
            serverPort: 19140,
            forVscodeWorkspace: true,
        })
    );

    assert.deepEqual(workspaceCfg.servers.mcdb_bridge.args, [
        '--host',
        '127.0.0.1',
        '--port',
        '19140',
        '--project',
        '${workspaceFolder}',
    ]);

    const remoteWithToken = JSON.parse(
        buildMcpClientConfigJson({
            bridgeInstalled: true,
            bridgeExePath: 'C:\\MCDevBench\\mcp\\bridge\\mcdk_stdio_bridge.exe',
            serverHost: '192.168.31.10',
            serverPort: 19133,
            authToken: 'secret-bearer-token-123',
            forVscodeWorkspace: false,
        })
    );

    assert.deepEqual(remoteWithToken.mcpServers.mcdb_bridge.args, [
        '--host',
        '192.168.31.10',
        '--port',
        '19133',
        '--token',
        'secret-bearer-token-123',
    ]);
});
