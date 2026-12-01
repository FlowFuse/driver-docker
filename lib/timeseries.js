/**
 * Helpers for the per-team QuestDB servers the Docker driver manages.
 *
 * Servers join the compose network, so hosted instances reach them by container name.
 * nginx-proxy publishes each one at `<slug>.<domain>` (VIRTUAL_HOST) and reads a per-host
 * file from the shared vhost.d directory that limits the host to the QWP paths and /ping.
 */
const fs = require('fs/promises')
const path = require('path')

const DEFAULT_IMAGE = 'questdb/questdb:10.2.0'
const DEFAULT_VHOST_DIR = '/etc/nginx/vhost.d'
const DATA_DIR = '/var/lib/questdb'
const HTTP_PORT = 9000
const LABEL_COMPONENT = 'flowfuse.com/component'
const LABEL_TEAM = 'flowfuse.com/team'
const LABEL_SLUG = 'flowfuse.com/timeseries'
// The QuestDB image has no curl or wget, so the health endpoint is read with bash's /dev/tcp
const HEALTH_CMD = ['bash', '-c', 'exec 3<>/dev/tcp/127.0.0.1/9003 && printf "GET / HTTP/1.0\\r\\n\\r\\n" >&3 && head -1 <&3 | grep -q " 200"']

function names (database, options) {
    const slug = database.meta.slug
    return {
        container: `ts-${slug}`,
        volume: `ts-${slug}`,
        host: `${slug}.${options.domain}`
    }
}

function parseMemory (value) {
    if (typeof value === 'number') {
        return value
    }
    const match = String(value).match(/^(\d+(?:\.\d+)?)\s*([kmgt]i?)?b?$/i)
    if (!match) {
        throw new Error(`Invalid memory size: ${value}`)
    }
    const unit = (match[2] || '').toLowerCase()
    const powers = { '': 0, k: 1, ki: 1, m: 2, mi: 2, g: 3, gi: 3, t: 4, ti: 4 }
    return Math.round(Number(match[1]) * 1024 ** powers[unit])
}

function resources (tier) {
    const memory = parseMemory(tier.memory)
    return {
        Memory: memory,
        // Same as Memory so the container cannot use swap
        MemorySwap: memory,
        NanoCpus: Math.round(Number(tier.cpu) * 1e9)
    }
}

function isTls (options) {
    return options.tls ?? options.letsencrypt === true
}

function endpoints (database, options) {
    const { container, host } = names(database, options)
    const tls = isTls(options)
    return {
        internal: { host: container, port: HTTP_PORT },
        external: { protocol: tls ? 'wss' : 'ws', host, port: options.externalPort || (tls ? 443 : 80) }
    }
}

function containerSpec (database, { options, network, credentials, resources: limits, image }) {
    const { container, volume, host } = names(database, options)
    const env = [
        `QDB_HTTP_USER=${credentials.username}`,
        `QDB_HTTP_PASSWORD=${credentials.password}`,
        'QDB_PG_ENABLED=false',
        'QDB_LINE_TCP_ENABLED=false',
        'QDB_METRICS_ENABLED=true',
        'QDB_RAM_USAGE_LIMIT_PERCENT=80',
        // With HTTP auth on, the health endpoint would otherwise need credentials too
        'QDB_HTTP_HEALTH_CHECK_AUTHENTICATION_REQUIRED=false',
        'QDB_CONFIG_VALIDATION_STRICT=true',
        `VIRTUAL_HOST=${host}`,
        `VIRTUAL_PORT=${HTTP_PORT}`
    ]
    if (options.letsencrypt) {
        env.push(`LETSENCRYPT_HOST=${host}`)
    }
    const labels = {
        [LABEL_COMPONENT]: 'timeseries',
        [LABEL_SLUG]: database.meta.slug
    }
    if (database.Team?.hashid) {
        labels[LABEL_TEAM] = database.Team.hashid
    }
    return {
        name: container,
        Image: image,
        Env: env,
        Labels: labels,
        Healthcheck: {
            Test: ['CMD', ...HEALTH_CMD],
            Interval: 10e9,
            Timeout: 5e9,
            Retries: 3,
            StartPeriod: 120e9
        },
        HostConfig: {
            NetworkMode: network,
            RestartPolicy: { Name: 'unless-stopped' },
            Mounts: [{ Type: 'volume', Source: volume, Target: DATA_DIR }],
            ...limits
        }
    }
}

const PROXY_HEADERS = [
    'proxy_set_header Host $http_host;',
    'proxy_set_header X-Real-IP $remote_addr;',
    'proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;',
    'proxy_set_header X-Forwarded-Proto $scheme;'
]

function exactLocation (route, { websocket }) {
    const lines = [`location = ${route} {`]
    lines.push('    proxy_pass http://$HOST;')
    lines.push(...PROXY_HEADERS.map(line => `    ${line}`))
    if (websocket) {
        lines.push(
            '    proxy_http_version 1.1;',
            '    proxy_set_header Upgrade $http_upgrade;',
            '    proxy_set_header Connection "upgrade";',
            '    proxy_read_timeout 3600s;'
        )
    }
    lines.push('}')
    return lines
}

/**
 * nginx-proxy includes `vhost.d/<host>` in the server block and `vhost.d/<host>_location`
 * inside the generated `location /`. Exact-match locations in the first file take
 * precedence over `location /`, so the allowed paths are proxied there (to the upstream
 * nginx-proxy names after the host) and the second file answers 404 for everything else.
 */
function vhostFiles (host) {
    const server = [
        '# Written by FlowFuse: only /ping and the QWP WebSocket paths are reachable from outside',
        ...exactLocation('/ping', { websocket: false }),
        ...exactLocation('/write/v4', { websocket: true }),
        ...exactLocation('/read/v1', { websocket: true }),
        ''
    ].join('\n').replaceAll('$HOST', host)
    const location = [
        '# Written by FlowFuse: everything outside the allowed paths is hidden',
        'return 404;',
        ''
    ].join('\n')
    return { server, location }
}

function vhostDir (options) {
    return options.vhostDir || DEFAULT_VHOST_DIR
}

async function writeVhostFiles (host, options) {
    const dir = vhostDir(options)
    const files = vhostFiles(host)
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(path.join(dir, host), files.server)
    await fs.writeFile(path.join(dir, `${host}_location`), files.location)
}

async function removeVhostFiles (host, options) {
    const dir = vhostDir(options)
    await fs.rm(path.join(dir, host), { force: true })
    await fs.rm(path.join(dir, `${host}_location`), { force: true })
}

function isNotFound (err) {
    return err.statusCode === 404
}

async function pullImage (docker, image) {
    const images = await docker.listImages({ filters: { reference: [image] } })
    if (images.length) {
        return
    }
    const stream = await docker.pull(image)
    await new Promise((resolve, reject) => {
        docker.modem.followProgress(stream, err => err ? reject(err) : resolve())
    })
}

async function exec (container, cmd) {
    const run = await container.exec({ Cmd: cmd, AttachStdout: true, AttachStderr: true })
    const stream = await run.start({})
    await new Promise(resolve => {
        stream.on('end', resolve)
        stream.on('close', resolve)
        stream.resume()
    })
    const result = await run.inspect()
    return result.ExitCode
}

// The health endpoint is checked from inside the container, so this works whether or not
// forge itself is on the compose network.
async function waitUntilReady (container, timeout) {
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
        const info = await container.inspect()
        if (!info.State.Running) {
            throw new Error(`QuestDB container stopped: ${info.State.Status} (exit code ${info.State.ExitCode})`)
        }
        if (await exec(container, HEALTH_CMD).catch(() => 1) === 0) {
            return
        }
        await new Promise(resolve => setTimeout(resolve, 2000))
    }
    throw new Error(`QuestDB did not become ready within ${timeout / 1000}s`)
}

async function removeContainer (docker, name) {
    try {
        await docker.getContainer(name).remove({ force: true })
    } catch (err) {
        if (!isNotFound(err)) {
            throw err
        }
    }
}

function envValue (env, key) {
    const entry = env.find(item => item.startsWith(`${key}=`))
    return entry?.slice(key.length + 1)
}

/**
 * The time-series methods of the driver. `context()` returns the driver's dockerode client,
 * network, app and `driver.options.timeseries` settings at call time.
 */
function createApi (context) {
    function settings () {
        const { docker, app, network, options } = context()
        if (!options.domain) {
            throw new Error('driver.options.timeseries.domain is required')
        }
        const timeseries = { ...options }
        return { docker, app, network: timeseries.network || network, options: timeseries }
    }

    async function volumeExists (docker, volume) {
        try {
            await docker.getVolume(volume).inspect()
            return true
        } catch (err) {
            if (isNotFound(err)) {
                return false
            }
            throw err
        }
    }

    async function startNew (database, { credentials, resources: limits, image }) {
        const { docker, network, options } = settings()
        await pullImage(docker, image)
        const container = await docker.createContainer(containerSpec(database, { options, network, credentials, resources: limits, image }))
        await container.start()
        await waitUntilReady(container, options.readyTimeout ?? 120000)
        return container
    }

    // What an existing server runs with, read back so rotate and upgrade keep it
    async function current (database) {
        const { docker, options } = settings()
        const info = await docker.getContainer(names(database, options).container).inspect()
        return {
            image: info.Config.Image,
            credentials: {
                username: envValue(info.Config.Env, 'QDB_HTTP_USER'),
                password: envValue(info.Config.Env, 'QDB_HTTP_PASSWORD')
            },
            resources: {
                Memory: info.HostConfig.Memory,
                MemorySwap: info.HostConfig.MemorySwap,
                NanoCpus: info.HostConfig.NanoCpus
            }
        }
    }

    return {
        createTimeseriesDatabase: async (database, { credentials, tier, image }) => {
            const { docker, options } = settings()
            const { container, volume, host } = names(database, options)
            const labels = { [LABEL_COMPONENT]: 'timeseries', [LABEL_SLUG]: database.meta.slug }
            let createdVolume = false
            let createdContainer = false
            try {
                if (!await volumeExists(docker, volume)) {
                    await docker.createVolume({ Name: volume, Labels: labels })
                    createdVolume = true
                }
                await writeVhostFiles(host, options)
                let existing = null
                try {
                    existing = docker.getContainer(container)
                    await existing.inspect()
                } catch (err) {
                    if (!isNotFound(err)) {
                        throw err
                    }
                    existing = null
                }
                let id
                if (existing) {
                    await existing.start().catch(err => {
                        // 304: already running
                        if (err.statusCode !== 304) {
                            throw err
                        }
                    })
                    await waitUntilReady(existing, options.readyTimeout ?? 120000)
                    id = existing.id
                } else {
                    createdContainer = true
                    const started = await startNew(database, {
                        credentials,
                        resources: resources(tier),
                        image: image || database.image || options.image || DEFAULT_IMAGE
                    })
                    id = started.id
                }
                return {
                    endpoints: endpoints(database, options),
                    meta: { containerId: id, volume }
                }
            } catch (err) {
                if (createdContainer) {
                    await removeContainer(docker, container).catch(() => {})
                }
                if (createdVolume) {
                    await docker.getVolume(volume).remove().catch(() => {})
                    await removeVhostFiles(host, options).catch(() => {})
                }
                throw err
            }
        },

        removeTimeseriesDatabase: async (database) => {
            const { docker, options } = settings()
            const { container, volume, host } = names(database, options)
            await removeContainer(docker, container)
            try {
                await docker.getVolume(volume).remove()
            } catch (err) {
                if (!isNotFound(err)) {
                    throw err
                }
            }
            await removeVhostFiles(host, options)
        },

        suspendTimeseriesDatabase: async (database) => {
            const { docker, options } = settings()
            await docker.getContainer(names(database, options).container).stop().catch(err => {
                // 304: already stopped
                if (err.statusCode !== 304) {
                    throw err
                }
            })
        },

        resumeTimeseriesDatabase: async (database) => {
            const { docker, options } = settings()
            const container = docker.getContainer(names(database, options).container)
            await container.start().catch(err => {
                if (err.statusCode !== 304) {
                    throw err
                }
            })
            await waitUntilReady(container, options.readyTimeout ?? 120000)
        },

        // Docker volumes have no size limit, so only CPU and memory change
        resizeTimeseriesDatabase: async (database, tier) => {
            const { docker, options } = settings()
            await docker.getContainer(names(database, options).container).update(resources(tier))
        },

        // Credentials are environment variables, so the container is recreated on the same volume
        rotateTimeseriesCredentials: async (database, credentials) => {
            const { docker, options } = settings()
            const previous = await current(database)
            await removeContainer(docker, names(database, options).container)
            await startNew(database, { credentials, resources: previous.resources, image: previous.image })
        },

        // The data stays on the volume. A new image that fails to start is replaced by the old
        // one, so a bad tag does not leave the team without a server.
        upgradeTimeseriesDatabase: async (database, image) => {
            const { docker, app, options } = settings()
            const { container } = names(database, options)
            const previous = await current(database)
            await pullImage(docker, image)
            await removeContainer(docker, container)
            try {
                await startNew(database, { credentials: previous.credentials, resources: previous.resources, image })
            } catch (err) {
                await removeContainer(docker, container).catch(() => {})
                await startNew(database, previous).catch(restoreErr => {
                    app.log.error(`[timeseries] restoring ${previous.image} for ${database.meta.slug} failed: ${restoreErr.message}`)
                })
                throw err
            }
        },

        // Slugs of every server this driver has created, whether or not forge still has a row
        listTimeseriesDatabases: async () => {
            const { docker } = settings()
            const containers = await docker.listContainers({ all: true, filters: { label: [`${LABEL_COMPONENT}=timeseries`] } })
            return containers.map(entry => {
                const labelled = entry.Labels?.[LABEL_SLUG]
                if (labelled) {
                    return labelled
                }
                const name = (entry.Names?.[0] || '').replace(/^\//, '')
                return name.startsWith('ts-') ? name.slice(3) : name
            })
        },

        getTimeseriesDatabaseState: async (database) => {
            const { docker, options } = settings()
            try {
                const { State } = await docker.getContainer(names(database, options).container).inspect()
                if (!State.Running) {
                    return State.Dead || State.OOMKilled ? 'error' : 'stopped'
                }
                if (State.Restarting) {
                    return 'error'
                }
                switch (State.Health?.Status) {
                    case 'starting':
                        return 'starting'
                    case 'unhealthy':
                        return 'error'
                    default:
                        return 'running'
                }
            } catch (err) {
                if (isNotFound(err)) {
                    return 'unknown'
                }
                throw err
            }
        }
    }
}

module.exports = {
    createApi,
    DEFAULT_IMAGE,
    HEALTH_CMD,
    LABEL_COMPONENT,
    LABEL_SLUG,
    names,
    parseMemory,
    resources,
    endpoints,
    containerSpec,
    vhostFiles,
    writeVhostFiles,
    removeVhostFiles
}
