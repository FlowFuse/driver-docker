# FlowFuse Docker Container Driver

FlowFuse driver to create projects as docker containers

## Configuration

In the `flowforge.yml` file

```yaml
...
driver:
  type: docker
  options:
    socket: /tmp/docker.sock
    registry: containers.flowforge.com
    privateCA: /full/path/to/chain.pem
    logPassthrough: true
    storage:
      enabled: true
```

 - `registry` is the Docker Registry to load Stack Containers from (default: Docker Hub)
 - `socket` is the path to the docker unix domain socket (default: /var/run/docker.sock)
 - `privateCA`: is the fully qualified path to a pem file containing trusted CA cert chain (default: not set)
 - `logPassthrough` Have Node-RED logs printed in JSON format to container stdout (default: false)
 - `storage.enabled` enables volume-based persistent storage for Node-RED instance (default: false)

### Configuration via environment variables

 - `DOCKER_SOCKET` - Path to docker unix domain socket

## Time-series databases

The driver can run one QuestDB server per team (QuestDB 10.0 or later, accessed over QWP). It is enabled by the forge `timeseries` configuration and uses the `driver.options.timeseries` settings below.

```yaml
driver:
  type: docker
  options:
    timeseries:
      domain: ts.example.com
      network: flowforge
      image: questdb/questdb:10.2.0
      size:
        cpu: 1
        memory: 2Gi
```

 - `domain` is optional. Each server is published at `<team hashid>.<domain>` (default: `ts.` followed by the forge `domain`)
 - `network` is the Docker network the servers join (default: the compose network the driver detected)
 - `tls` serves the server hosts over https, so the external endpoint is `wss` on port 443 instead of `ws` on port 80 (default: true)
 - `externalPort` is the port devices connect to when nginx-proxy is published on a port other than 80 or 443 (default: 443 with `tls`, otherwise 80)
 - `image` is the QuestDB image new servers run (default: `questdb/questdb:10.2.0`)
 - `size` is the CPU and memory limit of every server, `{ cpu, memory, storage }` (default: `{ cpu: 1, memory: 2Gi, storage: 20Gi }`). Docker volumes have no size limit, so `storage` is not enforced
 - `readyTimeout` is how many milliseconds to wait for a new server to become healthy (default: 120000)

Each server runs in a container and named volume called `ts-<team hashid, lowercase>`.

### What the compose setup must provide

 - The forge container needs the Docker socket, as it does for instances
 - nginx-proxy must be on the same network as the servers, and the DNS records for `*.<domain>` must point at it

The driver sets `VIRTUAL_HOST`, `VIRTUAL_PORT` and `LETSENCRYPT_HOST` on each container, so nginx-proxy and acme-companion publish the host and request its certificate. Every QuestDB path is reachable through it, including the REST API, ILP over HTTP, QWP and the web console. PGWire and TCP ILP are disabled.
