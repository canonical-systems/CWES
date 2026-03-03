# CWES - Continuous Workflow Execution Service

Auto-scaling story execution service with KEDA Redis-based scaling.

## Architecture

See [Architecture Documentation](../../docs/architecture/2043-cwes-autoscale.md)

## Quick Start

### Local Development

```bash
# Install dependencies
npm install

# Build
npm run build

# Run (requires Redis)
export REDIS_HOST=localhost
export REDIS_PORT=6379
export MAX_CONCURRENT_PER_REPLICA=10
npm start
```

### Configuration

**Environment Variables**:

| Variable | Default | Description |
|----------|---------|-------------|
| `REDIS_HOST` | localhost | Redis server hostname |
| `REDIS_PORT` | 6379 | Redis server port |
| `REDIS_PASSWORD` | - | Redis auth password |
| `MAX_CONCURRENT_PER_REPLICA` | 10 | Max concurrent executions per replica |
| `BACKLOG_DRAINER_ENABLED` | false | Enable backlog drainer service |
| `BACKLOG_DRAIN_INTERVAL_MS` | 5000 | Backlog drain tick interval (ms) |
| `BACKLOG_DRAIN_RATE_CSM` | 3 | Items per tick for CSM lane |
| `BACKLOG_DRAIN_RATE_SYNAPTIC` | 5 | Items per tick for Synaptic lane |

## Components

### Backlog Layer

**Interfaces** (`src/backlog/`):
- `IJobBacklog`: Backlog operations interface
- `RedisJobBacklog`: Redis sorted set implementation
- `BacklogDrainer`: Periodic drain service (currently stubbed)

**Usage**:
```typescript
import { RedisJobBacklog } from './backlog';

const backlog = new RedisJobBacklog(redis);
await backlog.enqueue({
  storyId: '2043',
  lane: 'csm',
  priority: 1,
  enqueuedAt: Date.now(),
  payload: { ... }
});

const items = await backlog.drain('csm', 5);
```

### Execution Loop

**Server** (`src/server.ts`):
- Polls `cwes:execution:queue` via BLPOP
- Enforces `MAX_CONCURRENT_PER_REPLICA` limit
- Tracks in-flight executions
- Graceful shutdown (waits for in-flight completion)

### Executor

**Stub** (`src/executor.ts`):
- Placeholder execution logic
- Publishes APPROVED/ANDON verdict to `cwes:result:{storyId}`
- Replace with actual CWES agent implementation

## Testing

### Manual Scaling Test

```bash
# Enqueue 10 jobs
for i in {1..10}; do
  redis-cli RPUSH cwes:execution:queue "{\"storyId\":\"test-$i\",\"payload\":{}}"
done

# Check queue depth
redis-cli LLEN cwes:execution:queue

# Monitor replica count (Azure)
az containerapp replica list --name cae-cwes --resource-group <rg>

# Monitor logs
az containerapp logs show --name cae-cwes --follow
```

### Expected Behavior

1. **10 items enqueued** → Queue depth = 10
2. **KEDA scales** → 4 replicas (10/3 = 3.33, rounds up)
3. **Each replica** → Processes 2-3 jobs concurrently (up to MAX_CONCURRENT_PER_REPLICA)
4. **Queue empties** → After 300s idle, scales back to 1 replica

## Deployment

See `infra/azure/container-apps/cwes-service.bicep`

```bash
az deployment group create \
  --resource-group <rg> \
  --template-file cwes-service.bicep \
  --parameters \
    environmentId=<env-id> \
    redisConnectionString=<redis-conn-str> \
    containerImage=<acr>.azurecr.io/cwes:latest
```

## Monitoring

**Key Metrics**:
- Queue depth: `LLEN cwes:execution:queue`
- Backlog depth: `ZCARD cwes:backlog:{lane}`
- Replica count: Azure Portal or `az containerapp replica list`
- Concurrency: CWES logs

**Health Checks**:
- Redis connectivity
- Queue polling active
- No stuck jobs (monitor execution duration)

## Troubleshooting

**Replicas not scaling**:
1. Check KEDA scaler logs: `kubectl logs -n kube-system -l app=keda-operator`
2. Verify Redis connection in secret
3. Confirm queue name matches: `cwes:execution:queue`

**High concurrency not processing**:
1. Check `MAX_CONCURRENT_PER_REPLICA` value
2. Monitor logs for "At concurrency limit" messages
3. Verify execution time (slow executions → backpressure)

**Jobs stuck in backlog**:
1. Ensure `BACKLOG_DRAINER_ENABLED=true`
2. Check drain rate configuration
3. Monitor BacklogDrainer logs for drain ticks
