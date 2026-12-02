const assert = require('node:assert/strict')
const { describe, it } = require('node:test')

const timeseries = require('../lib/timeseries')

const database = { Team: { hashid: 'TeamHash1' }, image: null }
const credentials = { username: 't_dockertest01', password: 'pass-1' }
const size = { cpu: 1, memory: '1Gi', storage: '20Gi' }
const options = { domain: 'ts.example.com' }

describe('memory sizes', () => {
    it('parses the memory units sizes use', () => {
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
        options,
        network: 'flowforge',
        credentials,
        resources: timeseries.resources(size),
        image: timeseries.DEFAULT_IMAGE
    })

    it('passes credentials and disables PGWire and TCP ILP', () => {
        assert.ok(spec.Env.includes('QDB_HTTP_USER=t_dockertest01'))
        assert.ok(spec.Env.includes('QDB_HTTP_PASSWORD=pass-1'))
        assert.ok(spec.Env.includes('QDB_PG_ENABLED=false'))
        assert.ok(spec.Env.includes('QDB_LINE_TCP_ENABLED=false'))
        assert.ok(!spec.Env.some(entry => entry.startsWith('QDB_PG_USER') || entry.startsWith('QDB_PG_PASSWORD')))
    })

    it('registers the host with nginx-proxy and the certificate companion', () => {
        assert.ok(spec.Env.includes('VIRTUAL_HOST=teamhash1.ts.example.com'))
        assert.ok(spec.Env.includes('VIRTUAL_PORT=9000'))
        assert.ok(spec.Env.includes('LETSENCRYPT_HOST=teamhash1.ts.example.com'))
    })

    it('runs the default image on its own volume and the compose network', () => {
        assert.equal(spec.name, 'ts-teamhash1')
        assert.equal(spec.Image, 'questdb/questdb:10.2.0')
        assert.equal(spec.HostConfig.NetworkMode, 'flowforge')
        assert.equal(spec.HostConfig.RestartPolicy.Name, 'unless-stopped')
        assert.deepEqual(spec.HostConfig.Mounts, [{ Type: 'volume', Source: 'ts-teamhash1', Target: '/var/lib/questdb' }])
        assert.equal(spec.HostConfig.Memory, 1024 ** 3)
        assert.equal(spec.HostConfig.NanoCpus, 1e9)
        assert.equal(spec.Labels['flowfuse.com/team'], 'TeamHash1')
        assert.equal(spec.Labels['flowfuse.com/timeseries'], 'teamhash1')
    })
})

describe('endpoints', () => {
    it('is wss on port 443 by default and only external', () => {
        assert.deepEqual(timeseries.endpoints(database, options), {
            external: { protocol: 'wss', host: 'teamhash1.ts.example.com', port: 443 }
        })
    })

    it('uses ws on port 80 without TLS', () => {
        assert.deepEqual(timeseries.endpoints(database, { ...options, tls: false }).external, { protocol: 'ws', host: 'teamhash1.ts.example.com', port: 80 })
    })

    it('advertises the configured external port', () => {
        assert.equal(timeseries.endpoints(database, { ...options, externalPort: 8443 }).external.port, 8443)
        assert.equal(timeseries.endpoints(database, { ...options, tls: false, externalPort: 8080 }).external.port, 8080)
        assert.equal(timeseries.endpoints(database, { ...options, tls: null }).external.protocol, 'ws')
    })
})
