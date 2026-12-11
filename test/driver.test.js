const assert = require('node:assert/strict')
const { describe, it } = require('node:test')

const timeseries = require('../lib/timeseries')

const database = { Team: { hashid: 'TeamHash1' } }
const credentials = { username: 't_dockertest01', password: 'pass-1' }

function notFound () {
    return Object.assign(new Error('not found'), { statusCode: 404 })
}

// A dockerode double that keeps containers and volumes in memory
function fakeDocker () {
    const containers = new Map()
    const volumes = new Set()
    const calls = []
    const docker = {
        containers,
        volumes,
        calls,
        listImages: async () => [{}],
        listContainers: async () => [...containers.values()].map(entry => ({ Names: [`/${entry.spec.name}`], Labels: entry.spec.Labels })),
        createVolume: async ({ Name }) => { volumes.add(Name) },
        getVolume: name => ({
            inspect: async () => {
                if (!volumes.has(name)) {
                    throw notFound()
                }
            },
            remove: async () => {
                if (!volumes.delete(name)) {
                    throw notFound()
                }
            }
        }),
        createContainer: async spec => {
            containers.set(spec.name, { spec, running: false })
            return docker.getContainer(spec.name)
        },
        getContainer: name => ({
            id: `id-${name}`,
            inspect: async () => {
                const entry = containers.get(name)
                if (!entry) {
                    throw notFound()
                }
                return {
                    Config: { Image: entry.spec.Image, Env: entry.spec.Env },
                    HostConfig: entry.spec.HostConfig,
                    State: { Running: entry.running, Status: entry.running ? 'running' : 'exited', ExitCode: 0, Health: { Status: entry.health || 'healthy' } }
                }
            },
            start: async () => {
                calls.push(['start', name])
                containers.get(name).running = true
            },
            stop: async () => {
                calls.push(['stop', name])
                containers.get(name).running = false
            },
            update: async limits => {
                calls.push(['update', name, limits])
                Object.assign(containers.get(name).spec.HostConfig, limits)
            },
            remove: async () => {
                if (!containers.delete(name)) {
                    throw notFound()
                }
            },
            exec: async () => ({
                start: async () => ({ on: (event, cb) => event === 'end' && cb(), resume () {} }),
                inspect: async () => ({ ExitCode: docker.healthExit ?? 0 })
            })
        })
    }
    return docker
}

describe('time-series driver methods', () => {
    function setup (extra = {}, config = {}) {
        const docker = fakeDocker()
        const api = timeseries.createApi(() => ({
            docker,
            app: { log: { error () {} }, config: { domain: 'example.com', ...config } },
            network: 'flowforge',
            options: { readyTimeout: 100, ...extra }
        }))
        return { docker, api }
    }

    it('returns a ws endpoint when the platform base URL is http', async () => {
        const { api } = setup({}, { base_url: 'http://forge.example.com' })
        const result = await api.createTimeseriesDatabase(database, { credentials })
        assert.deepEqual(result.endpoints, {
            external: { protocol: 'ws', host: 'teamhash1.ts.example.com', port: 80 }
        })
    })

    it('returns a wss endpoint when the platform base URL is https', async () => {
        const { api } = setup({}, { base_url: 'https://forge.example.com' })
        const result = await api.createTimeseriesDatabase(database, { credentials })
        assert.equal(result.endpoints.external.protocol, 'wss')
    })

    it('creates a server and returns its endpoints', async () => {
        const { docker, api } = setup()
        const result = await api.createTimeseriesDatabase(database, { credentials })
        assert.deepEqual(result.endpoints, {
            external: { protocol: 'wss', host: 'teamhash1.ts.example.com', port: 443 }
        })
        assert.deepEqual(result.meta, { containerId: 'id-ts-teamhash1', volume: 'ts-teamhash1' })
        assert.ok(docker.volumes.has('ts-teamhash1'))
        assert.equal(await api.getTimeseriesDatabaseState(database), 'running')
        await api.removeTimeseriesDatabase(database)
    })

    it('runs the default image and size', async () => {
        const { docker, api } = setup()
        await api.createTimeseriesDatabase(database, { credentials })
        const spec = docker.containers.get('ts-teamhash1').spec
        assert.equal(spec.Image, timeseries.DEFAULT_IMAGE)
        assert.equal(spec.HostConfig.Memory, 2 * 1024 ** 3)
        assert.equal(spec.HostConfig.NanoCpus, 1e9)
        await api.removeTimeseriesDatabase(database)
    })

    it('uses the image and size from the driver options', async () => {
        const { docker, api } = setup({ image: 'questdb/questdb:10.3.0', size: { cpu: 0.5, memory: '1Gi' } })
        await api.createTimeseriesDatabase(database, { credentials })
        const spec = docker.containers.get('ts-teamhash1').spec
        assert.equal(spec.Image, 'questdb/questdb:10.3.0')
        assert.equal(spec.HostConfig.Memory, 1024 ** 3)
        assert.equal(spec.HostConfig.NanoCpus, 0.5e9)
        await api.removeTimeseriesDatabase(database)
    })

    it('keeps the volume and reuses the container when called again', async () => {
        const { docker, api } = setup()
        await api.createTimeseriesDatabase(database, { credentials })
        const before = docker.containers.get('ts-teamhash1')
        await api.createTimeseriesDatabase(database, { credentials })
        assert.equal(docker.containers.get('ts-teamhash1'), before)
        await api.removeTimeseriesDatabase(database)
    })

    it('removes only what it created when the server never becomes ready', async () => {
        const { docker, api } = setup()
        docker.healthExit = 1
        await assert.rejects(api.createTimeseriesDatabase(database, { credentials }), /did not become ready/)
        assert.equal(docker.containers.size, 0)
        assert.equal(docker.volumes.size, 0)
    })

    it('keeps an existing volume when recreating fails', async () => {
        const { docker, api } = setup()
        docker.volumes.add('ts-teamhash1')
        docker.healthExit = 1
        await assert.rejects(api.createTimeseriesDatabase(database, { credentials }))
        assert.equal(docker.containers.size, 0)
        assert.ok(docker.volumes.has('ts-teamhash1'))
    })

    it('suspends and resumes', async () => {
        const { api } = setup()
        await api.createTimeseriesDatabase(database, { credentials })
        await api.suspendTimeseriesDatabase(database)
        assert.equal(await api.getTimeseriesDatabaseState(database), 'stopped')
        await api.resumeTimeseriesDatabase(database)
        assert.equal(await api.getTimeseriesDatabaseState(database), 'running')
        await api.removeTimeseriesDatabase(database)
    })

    it('reports unknown for a missing container', async () => {
        const { api } = setup()
        assert.equal(await api.getTimeseriesDatabaseState(database), 'unknown')
    })

    it('rotates credentials keeping image and limits', async () => {
        const { docker, api } = setup()
        await api.createTimeseriesDatabase(database, { credentials })
        await api.rotateTimeseriesCredentials(database, { username: 't_dockertest01', password: 'pass-2' })
        const spec = docker.containers.get('ts-teamhash1').spec
        assert.ok(spec.Env.includes('QDB_HTTP_PASSWORD=pass-2'))
        assert.equal(spec.Image, 'questdb/questdb:10.2.0')
        assert.equal(spec.HostConfig.Memory, 2 * 1024 ** 3)
        await api.removeTimeseriesDatabase(database)
    })

    it('lists servers by team id and removes everything', async () => {
        const { docker, api } = setup()
        await api.createTimeseriesDatabase(database, { credentials })
        assert.deepEqual(await api.listTimeseriesDatabases(), ['teamhash1'])
        await api.removeTimeseriesDatabase(database)
        assert.equal(docker.containers.size, 0)
        assert.equal(docker.volumes.size, 0)
        await api.removeTimeseriesDatabase(database)
    })

    it('uses the domain option over the default', async () => {
        const { docker, api } = setup({ domain: 'ts.flowfuse.com' })
        const result = await api.createTimeseriesDatabase(database, { credentials })
        assert.equal(result.endpoints.external.host, 'teamhash1.ts.flowfuse.com')
        assert.ok(docker.containers.get('ts-teamhash1').spec.Env.includes('VIRTUAL_HOST=teamhash1.ts.flowfuse.com'))
        await api.removeTimeseriesDatabase(database)
    })

    it('requires a domain when the instance has none', async () => {
        const docker = fakeDocker()
        const api = timeseries.createApi(() => ({ docker, app: { log: { error () {} }, config: {} }, network: 'flowforge', options: {} }))
        await assert.rejects(api.createTimeseriesDatabase(database, { credentials }), /domain is required/)
    })
})
