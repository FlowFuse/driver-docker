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
      domain: example.com
      network: flowforge
      letsencrypt: true
      vhostDir: /etc/nginx/vhost.d
```

 - `domain` is required. Each server is published at `<slug>.<domain>`
 - `network` is the Docker network the servers join (default: the compose network the driver detected)
 - `letsencrypt` adds `LETSENCRYPT_HOST` so acme-companion requests a certificate for each server host (default: false)
 - `tls` serves the server hosts over https, so the external endpoint is `wss` on port 443 instead of `ws` on port 80 (default: the value of `letsencrypt`)
 - `vhostDir` is the nginx-proxy `vhost.d` directory shared with forge (default: `/etc/nginx/vhost.d`)
 - `externalPort` is the port devices connect to when nginx-proxy is published on a port other than 80 or 443 (default: 443 with `tls`, otherwise 80)
 - `readyTimeout` is how many milliseconds to wait for a new server to become healthy (default: 120000)

Each server runs `questdb/questdb:10.2.0` unless forge asks for another image, in a container and named volume called `ts-<slug>`. Hosted instances reach it at `ts-<slug>:9000` over the compose network.

### What the compose setup must provide

 - The forge container needs the Docker socket, as it does for instances
 - The forge and nginx-proxy containers must mount the same `vhost.d` volume, at `vhostDir` in forge and `/etc/nginx/vhost.d` in nginx-proxy
 - nginx-proxy must be on the same network as the servers, and the DNS records for `*.<domain>` must point at it

For every server the driver writes two files into `vhost.d`. The file named after the host adds exact-match locations for `/ping`, `/write/v4` and `/read/v1`, with WebSocket upgrade headers and a one hour read timeout. The `<host>_location` file makes every other path return 404, so the REST API and the web console are not reachable from outside.
