const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { describe, it, before, after } = require('node:test')

const timeseries = require('../lib/timeseries')

const database = { meta: { slug: 'dockertest01' }, Team: { hashid: 'TeamHash1' }, image: null }
const credentials = { username: 't_dockertest01', password: 'pass-1' }
const tier = { cpu: 1, memory: '1Gi' }
const options = { domain: 'ts.example.com' }

describe('memory sizes', () => {
    it('parses the units tiers use', () => {
        assert.equal(timeseries.parseMemory('2g'), 2 * 1024 ** 3)
        assert.equal(timeseries.parseMemory('2Gi'), 2 * 1024 ** 3)
        assert.equal(timeseries.parseMemory('512m'), 512 * 1024 ** 2)
        assert.equal(timeseries.parseMemory(1024), 1024)
    })

    it('rejects anything else', () => {
        assert.throws(() => timeseries.parseMemory('lots'), /Invalid memory size/)
    })
})

describe('container spec', () => {
    const spec = timeseries.containerSpec(database, {
        options: { ...options, letsencrypt: true },
        network: 'flowforge',
        credentials,
        resources: timeseries.resources(tier),
        image: timeseries.DEFAULT_IMAGE
    })

    it('passes credentials and disables PGWire and TCP ILP', () => {
        assert.ok(spec.Env.includes('QDB_HTTP_USER=t_dockertest01'))
        assert.ok(spec.Env.includes('QDB_HTTP_PASSWORD=pass-1'))
        assert.ok(spec.Env.includes('QDB_PG_ENABLED=false'))
        assert.ok(spec.Env.includes('QDB_LINE_TCP_ENABLED=false'))
        assert.ok(!spec.Env.some(entry => entry.startsWith('QDB_PG_USER') || entry.startsWith('QDB_PG_PASSWORD')))
    })

    it('registers the host with nginx-proxy', () => {
        assert.ok(spec.Env.includes('VIRTUAL_HOST=dockertest01.ts.example.com'))
        assert.ok(spec.Env.includes('VIRTUAL_PORT=9000'))
        assert.ok(spec.Env.includes('LETSENCRYPT_HOST=dockertest01.ts.example.com'))
    })

    it('runs the default image on its own volume and the compose network', () => {
        assert.equal(spec.name, 'ts-dockertest01')
        assert.equal(spec.Image, 'questdb/questdb:10.2.0')
        assert.equal(spec.HostConfig.NetworkMode, 'flowforge')
        assert.equal(spec.HostConfig.RestartPolicy.Name, 'unless-stopped')
        assert.deepEqual(spec.HostConfig.Mounts, [{ Type: 'volume', Source: 'ts-dockertest01', Target: '/var/lib/questdb' }])
        assert.equal(spec.HostConfig.Memory, 1024 ** 3)
        assert.equal(spec.HostConfig.NanoCpus, 1e9)
        assert.equal(spec.Labels['flowfuse.com/team'], 'TeamHash1')
        assert.equal(spec.Labels['flowfuse.com/timeseries'], 'dockertest01')
    })

    it('omits LETSENCRYPT_HOST without letsencrypt', () => {
        const plain = timeseries.containerSpec(database, {
            options,
            network: 'flowforge',
            credentials,
            resources: timeseries.resources(tier),
            image: timeseries.DEFAULT_IMAGE
        })
        assert.ok(!plain.Env.some(entry => entry.startsWith('LETSENCRYPT_HOST')))
    })
})

describe('endpoints', () => {
    it('uses ws on port 80 without TLS', () => {
        assert.deepEqual(timeseries.endpoints(database, options), {
            internal: { host: 'ts-dockertest01', port: 9000 },
            external: { protocol: 'ws', host: 'dockertest01.ts.example.com', port: 80 }
        })
    })

    it('uses wss on port 443 with letsencrypt or tls', () => {
        const external = { protocol: 'wss', host: 'dockertest01.ts.example.com', port: 443 }
        assert.deepEqual(timeseries.endpoints(database, { ...options, letsencrypt: true }).external, external)
        assert.deepEqual(timeseries.endpoints(database, { ...options, tls: true }).external, external)
        assert.equal(timeseries.endpoints(database, { ...options, letsencrypt: true, tls: false }).external.protocol, 'ws')
    })

    it('advertises the configured external port when nginx-proxy listens on another port', () => {
        assert.equal(timeseries.endpoints(database, { ...options, externalPort: 8080 }).external.port, 8080)
        assert.equal(timeseries.endpoints(database, { ...options, tls: true, externalPort: 8443 }).external.port, 8443)
    })
})

describe('vhost files', () => {
    const host = 'dockertest01.ts.example.com'
    const files = timeseries.vhostFiles(host)

    it('allows exactly /ping, /write/v4 and /read/v1', () => {
        const routes = [...files.server.matchAll(/location = (\S+) \{/g)].map(match => match[1])
        assert.deepEqual(routes, ['/ping', '/write/v4', '/read/v1'])
        assert.ok(!/location [^=]/.test(files.server))
    })

    it('proxies to the upstream nginx-proxy names after the host', () => {
        assert.equal(files.server.match(/proxy_pass http:\/\/\S+;/g).length, 3)
        assert.ok(files.server.includes(`proxy_pass http://${host};`))
        assert.ok(!files.server.includes('$HOST'))
    })

    it('forwards WebSocket upgrades with a long read timeout on the QWP paths', () => {
        const blocks = files.server.split('location = ').slice(1)
        for (const block of blocks) {
            const websocket = !block.startsWith('/ping')
            assert.equal(block.includes('proxy_http_version 1.1;'), websocket)
            assert.equal(block.includes('proxy_set_header Upgrade $http_upgrade;'), websocket)
            assert.equal(block.includes('proxy_set_header Connection "upgrade";'), websocket)
            assert.equal(block.includes('proxy_read_timeout 3600s;'), websocket)
        }
    })

    it('answers 404 for everything else', () => {
        assert.match(files.location, /^return 404;$/m)
    })

    describe('on disk', () => {
        let dir

        before(async () => {
            dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ts-vhost-'))
        })

        after(async () => {
            await fs.rm(dir, { recursive: true, force: true })
        })

        it('writes and removes both files in the shared directory', async () => {
            const opts = { ...options, vhostDir: path.join(dir, 'vhost.d') }
            await timeseries.writeVhostFiles(host, opts)
            assert.deepEqual((await fs.readdir(opts.vhostDir)).sort(), [host, `${host}_location`])
            assert.equal(await fs.readFile(path.join(opts.vhostDir, host), 'utf8'), files.server)
            await timeseries.removeVhostFiles(host, opts)
            assert.deepEqual(await fs.readdir(opts.vhostDir), [])
            await timeseries.removeVhostFiles(host, opts)
        })
    })
})
