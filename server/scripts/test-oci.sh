#!/usr/bin/env bash
# Run against a locally built image. The four anonymous volumes belong only to this test.
set -euo pipefail
umask 077
image=${1:?usage: test-oci.sh IMAGE linux/amd64|linux/arm64}
platform=${2:?pass the platform to verify}
case "$platform" in
  linux/amd64) target=x64; machine=62 ;;
  linux/arm64) target=arm64; machine=183 ;;
  *) echo "Unsupported test platform: $platform" >&2; exit 2 ;;
esac

scratch=$(mktemp -d)
container=
volumes=()
cleanup() {
  if [[ -n "$container" ]]; then docker rm -f "$container" >/dev/null || true; fi
  for volume in "${volumes[@]}"; do docker volume rm "$volume" >/dev/null || true; done
  rm -f "$scratch/data.tar" "$scratch/keys.tar"
  rmdir "$scratch"
}
trap cleanup EXIT
for _ in 1 2 3 4; do volumes+=("$(docker volume create)"); done
isolated=(--platform "$platform" --init --read-only --tmpfs /tmp:mode=1777 --network none
          --cap-drop ALL --security-opt no-new-privileges)
start() {
  container=$(docker create "${isolated[@]}" --health-interval 2s --health-start-period 5s \
    -e LANG=es_ES.UTF-8 -e LANGUAGE=fr:en.UTF-8:es \
    -v "$1:/var/lib/faro-data" -v "$2:/var/lib/faro-keys" "$image")
  docker start "$container" >/dev/null
  for ((i=0; i<120; i++)); do
    case "$(docker inspect -f '{{.State.Status}}/{{.State.Health.Status}}' "$container")" in
      running/healthy) return ;;
      exited/*|dead/*) break ;;
    esac
    sleep 1
  done
  docker inspect -f '{{.State.Status}} (exit {{.State.ExitCode}}), health: {{.State.Health.Status}}' "$container" >&2
  echo "Faro failed to become healthy on $platform" >&2
  return 1
}
discard() {
  docker rm "$container" >/dev/null
  container=
}
id_of_base() {
  docker exec "$container" faro-server status | docker exec -i "$container" node -pe \
    'JSON.parse(require("node:fs").readFileSync(0, "utf8")).baseId'
}
check_language() {
  docker exec "$container" faro-server status | docker exec -i "$container" node --input-type=module -e '
    import assert from "node:assert/strict"
    import { readFileSync } from "node:fs"
    const { port } = JSON.parse(readFileSync(0, "utf8"))
    const page = await fetch(`http://127.0.0.1:${port}/api/mcp/oauth/callback?error=access_denied`)
    assert.equal(page.status, 200)
    assert.match(await page.text(), /<html lang="en">/)
  '
}
chat() {
  docker exec -i -w /opt/faro/server "$container" node - "$1" <<'JS'
const assert = require('node:assert/strict')
const { existsSync } = require('node:fs')
const { DatabaseSync } = require('node:sqlite')
const file = process.env.XDG_DATA_HOME + '/faro/faro.db'
assert.ok(existsSync(file), 'the base has no database')
const db = new DatabaseSync(file, { timeout: 5000 })
const message = 'Faro OCI recovery fixture'
if (process.argv[2] === 'write') {
  const agent = db.prepare('SELECT id FROM agents ORDER BY id LIMIT 1').get().id
  const now = new Date().toISOString()
  db.exec('BEGIN')
  db.prepare('INSERT INTO conversations (id, agent_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run('oci-chat', agent, 'Restore test', now, now)
  db.prepare('INSERT INTO messages (id, conversation_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('oci-message', 'oci-chat', 'user', message, now)
  db.exec('COMMIT')
}
assert.equal(db.prepare('SELECT content FROM messages WHERE conversation_id = ? AND id = ?').get('oci-chat', 'oci-message')?.content, message)
assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok')
db.close()
JS
}

start "${volumes[0]}" "${volumes[1]}"
check_language
sh "$(dirname "$0")/test-phone-photo.sh" docker exec -i "$container"
base=$(id_of_base)
[[ "$base" =~ ^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$ ]]
[[ "$(docker exec "$container" id -u)" != 0 && -z "$(docker port "$container")" ]]
docker exec "$container" node -e '
  const assert = require("node:assert/strict")
  const fs = require("node:fs")
  assert.equal(process.arch, process.argv[1])
  const binary = fs.readFileSync(process.env.FARO_TSNET_BIN)
  assert.equal(binary.subarray(0, 4).toString("hex"), "7f454c46")
  assert.equal(binary.readUInt16LE(18), Number(process.argv[2]))
' "$target" "$machine"
docker exec "$container" sh -ec 'test -s "$SSL_CERT_FILE" && test -s /opt/faro/THIRD_PARTY_LICENSES.md &&
  test -w "$HOME" && test ! -w /opt/faro && test "$(stat -c %a "$XDG_CONFIG_HOME/faro/server.key")" = 600'
docker exec "$container" node -e 'if ((await fetch("http://127.0.0.1:47820/api/state")).status !== 401) process.exit(1)'
key_digest=$(docker exec "$container" sha256sum /var/lib/faro-keys/faro/server.key)
chat write

verify_recovery() {
  [[ "$(id_of_base)" == "$base" ]]
  [[ "$(docker exec "$container" sha256sum /var/lib/faro-keys/faro/server.key)" == "$key_digest" ]]
  [[ "$(docker exec "$container" faro-server devices)" == '[]' ]]
  chat read
}

docker kill "$container" >/dev/null
discard
start "${volumes[0]}" "${volumes[1]}"
verify_recovery
docker stop -t 30 "$container" >/dev/null
[[ "$(docker inspect -f '{{.State.ExitCode}}' "$container")" == 0 ]]
discard

# Archive a stopped base and restore into empty volumes. Never print archive contents or the key.
for index in 0 1; do
  if [[ $index == 0 ]]; then mount=/var/lib/faro-data; file=data.tar; else mount=/var/lib/faro-keys; file=keys.tar; fi
  # The mount point belongs to root. Archive all entries underneath, including hidden ones.
  docker run --rm "${isolated[@]}" -v "${volumes[index]}:$mount:ro" -w "$mount" --entrypoint bash "$image" \
    -o pipefail -c 'find . -mindepth 1 -maxdepth 1 -print0 | tar -cf - --null -T -' > "$scratch/$file"
  docker run --rm -i "${isolated[@]}" -v "${volumes[index+2]}:$mount" --entrypoint tar "$image" \
    -C "$mount" --no-overwrite-dir -xf - < "$scratch/$file"
done
start "${volumes[2]}" "${volumes[3]}"
verify_recovery
echo "PASS $platform: target runtime and tunnel, private API, crash recovery and offline restore with chat and identity."
