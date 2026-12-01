const assert = require('node:assert/strict')
const { describe, it } = require('node:test')

const timeseries = require('../lib/timeseries')

const database = { meta: { slug: 'dockertest01' }, Team: { hashid: 'TeamHash1' }, image: null }
const credentials = { username: 't_dockertest01', password: 'pass-1' }
const tier = { cpu: 0.5, memory: '2Gi', storage: '20Gi' }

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
    function setup (extra = {}) {
        const docker = fakeDocker()
        const api = timeseries.createApi(() => ({
            docker,
            app: { log: { error () {} } },
            network: 'flowforge',
            options: { domain: 'ts.example.com', vhostDir: require('node:os').tmpdir() + '/ts-driver-vhost', readyTimeout: 100, ...extra }
        }))
        return { docker, api }
    }

    it('creates a server and returns its endpoints', async () => {
        const { docker, api } = setup()
        const result = await api.createTimeseriesDatabase(database, { credentials, tier })
        assert.deepEqual(result.endpoints, {
            internal: { host: 'ts-dockertest01', port: 9000 },
            external: { protocol: 'ws', host: 'dockertest01.ts.example.com', port: 80 }
        })
        assert.deepEqual(result.meta, { containerId: 'id-ts-dockertest01', volume: 'ts-dockertest01' })
        assert.ok(docker.volumes.has('ts-dockertest01'))
        assert.equal(await api.getTimeseriesDatabaseState(database), 'running')
        await api.removeTimeseriesDatabase(database)
    })

    it('keeps the volume and reuses the container when called again', async () => {
        const { docker, api } = setup()
        await api.createTimeseriesDatabase(database, { credentials, tier })
        const before = docker.containers.get('ts-dockertest01')
        await api.createTimeseriesDatabase(database, { credentials, tier })
        assert.equal(docker.containers.get('ts-dockertest01'), before)
        await api.removeTimeseriesDatabase(database)
    })

    it('removes only what it created when the server never becomes ready', async () => {
        const { docker, api } = setup()
        docker.healthExit = 1
        await assert.rejects(api.createTimeseriesDatabase(database, { credentials, tier }), /did not become ready/)
        assert.equal(docker.containers.size, 0)
        assert.equal(docker.volumes.size, 0)
    })

    it('keeps an existing volume when recreating fails', async () => {
        const { docker, api } = setup()
        docker.volumes.add('ts-dockertest01')
        docker.healthExit = 1
        await assert.rejects(api.createTimeseriesDatabase(database, { credentials, tier }))
        assert.equal(docker.containers.size, 0)
        assert.ok(docker.volumes.has('ts-dockertest01'))
    })

    it('suspends and resumes', async () => {
        const { api } = setup()
        await api.createTimeseriesDatabase(database, { credentials, tier })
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

    it('resizes CPU and memory', async () => {
        const { docker, api } = setup()
        await api.createTimeseriesDatabase(database, { credentials, tier })
        await api.resizeTimeseriesDatabase(database, { cpu: 1, memory: '3Gi' }, tier)
        const limits = docker.containers.get('ts-dockertest01').spec.HostConfig
        assert.equal(limits.Memory, 3 * 1024 ** 3)
        assert.equal(limits.NanoCpus, 1e9)
        await api.removeTimeseriesDatabase(database)
    })

    it('rotates credentials keeping image and limits', async () => {
        const { docker, api } = setup()
        await api.createTimeseriesDatabase(database, { credentials, tier })
        await api.rotateTimeseriesCredentials(database, { username: 't_dockertest01', password: 'pass-2' })
        const spec = docker.containers.get('ts-dockertest01').spec
        assert.ok(spec.Env.includes('QDB_HTTP_PASSWORD=pass-2'))
        assert.equal(spec.Image, 'questdb/questdb:10.2.0')
        assert.equal(spec.HostConfig.Memory, 2 * 1024 ** 3)
        await api.removeTimeseriesDatabase(database)
    })

    it('upgrades to a new image keeping credentials', async () => {
        const { docker, api } = setup()
        await api.createTimeseriesDatabase(database, { credentials, tier })
        await api.upgradeTimeseriesDatabase(database, 'questdb/questdb:10.3.0')
        const spec = docker.containers.get('ts-dockertest01').spec
        assert.equal(spec.Image, 'questdb/questdb:10.3.0')
        assert.ok(spec.Env.includes('QDB_HTTP_PASSWORD=pass-1'))
        await api.removeTimeseriesDatabase(database)
    })

    it('restores the previous image when the upgrade fails to start', async () => {
        const { docker, api } = setup()
        await api.createTimeseriesDatabase(database, { credentials, tier })
        const create = docker.createContainer
        docker.createContainer = async spec => {
            if (spec.Image.endsWith(':bad')) {
                const container = await create(spec)
                docker.healthExit = 1
                return container
            }
            docker.healthExit = 0
            return create(spec)
        }
        await assert.rejects(api.upgradeTimeseriesDatabase(database, 'questdb/questdb:bad'))
        assert.equal(docker.containers.get('ts-dockertest01').spec.Image, 'questdb/questdb:10.2.0')
        await api.removeTimeseriesDatabase(database)
    })

    it('lists servers by slug and removes everything', async () => {
        const { docker, api } = setup()
        await api.createTimeseriesDatabase(database, { credentials, tier })
        assert.deepEqual(await api.listTimeseriesDatabases(), ['dockertest01'])
        await api.removeTimeseriesDatabase(database)
        assert.equal(docker.containers.size, 0)
        assert.equal(docker.volumes.size, 0)
        await api.removeTimeseriesDatabase(database)
    })

    it('requires the domain setting', async () => {
        const { api } = setup({ domain: undefined })
        await assert.rejects(api.createTimeseriesDatabase(database, { credentials, tier }), /domain is required/)
    })
})
