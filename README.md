# Order Service

ECI Order orchestrator implementing Reserve -> Pay -> Ship flow.

## Features
- Idempotent `POST /v1/orders`
- Pricing fetch from Catalog service
- Inventory reserve/release orchestration
- Payment charge/refund orchestration
- Shipment creation and callback handling
- Totals signature hashing + banker rounding
- Distributed tracing with correlation IDs

## Quick Start

### Option 1: Local Development (No Docker)
1. Ensure PostgreSQL is running and `order_db` exists.
2. Create `.env` from `.env.example` (required: CATALOG_BASE_URL, INVENTORY_BASE_URL, PAYMENT_BASE_URL, SHIPPING_BASE_URL, NOTIFICATION_BASE_URL).
3. Ensure other services are running (Catalog, Inventory, Payment, Shipping, Notification).
4. Run:
   ```bash
   npm install
   npm run seed  # optional
   npm start
   ```
5. Service runs on `http://localhost:3003`

### Option 2: Docker (Single Service - requires other services running)
1. Build the Docker image:
   ```bash
   docker build -t eci-order-service:latest .
   ```
2. Create Docker network (if not exists):
   ```bash
   docker network create eci-net
   ```
3. Run PostgreSQL container:
   ```bash
   docker run -d --name order-db --network eci-net \
     -e POSTGRES_USER=user \
     -e POSTGRES_PASSWORD=password \
     -e POSTGRES_DB=order_db \
     -p 5433:5432 \
     postgres:16-alpine
   ```
4. Run the service container:
   ```bash
   docker run -d --name order-service --network eci-net \
     -e DATABASE_URL=postgres://user:password@order-db:5432/order_db \
     -e APP_PORT=3003 \
     -e CATALOG_BASE_URL=http://catalog-service:3001 \
     -e INVENTORY_BASE_URL=http://inventory-service:3002 \
     -e PAYMENT_BASE_URL=http://payment-service:3004 \
     -e SHIPPING_BASE_URL=http://shipping-service:3005 \
     -e NOTIFICATION_BASE_URL=http://notification-service:3006 \
     -p 3003:3003 \
     eci-order-service:latest
   ```
5. Verify running:
   ```bash
   curl http://localhost:3003/health
   ```

### Option 3: Docker Compose (Full Stack - from root directory)
From the `FullApplication/` root directory:
```bash
# Build all services and start the stack
docker compose -f docker-compose.yml up --build -d

# View logs
docker compose -f docker-compose.yml logs -f order-service

# Stop all services
docker compose -f docker-compose.yml down
```

### Seeding (PowerShell)
Run from the `FullApplication/` root directory:
```powershell
# Watch automatic seed progress
docker compose -f docker-compose.yml logs -f seed

# Rerun the seed job manually
docker compose -f docker-compose.yml up --build seed

# Seed only order service
docker compose -f docker-compose.yml exec order-service npm run seed
```

## Endpoints
- `GET /health` — Health check
- `POST /v1/orders` — Create order (idempotent Reserve→Pay→Ship orchestration)
- `GET /v1/orders` — List orders with pagination
- `GET /v1/orders/{orderId}` — Get order details
- `POST /v1/orders/{orderId}/cancel` — Cancel order with compensation (refund + release inventory)
- `POST /v1/orders/{orderId}/events/payment` — Callback from Payment service
- `POST /v1/orders/{orderId}/events/shipment` — Callback from Shipping service
- `GET /docs` — OpenAPI Swagger UI
- `GET /metrics` — Prometheus metrics

## Kubernetes Deployment (Minikube)

### Prerequisites
- Minikube running: `minikube start`
- kubectl configured
- All other services deployed first (Catalog, Inventory, Payment, Shipping, Notification)
- Image available in Minikube

### Deployment Steps

1. **Build image for Minikube**:
   ```bash
   eval $(minikube docker-env)
   docker build -t eci-order-service:latest .
   ```

2. **Apply Kubernetes manifests** (from service root):
   ```bash
   kubectl apply -f k8s/order-config.yaml
   kubectl apply -f k8s/order-db.yaml
   kubectl rollout status statefulset/order-db
   kubectl apply -f k8s/order-service.yaml
   kubectl rollout status deployment/order-service
   ```

3. **Verify deployment**:
   ```bash
   kubectl get pods -l app=order-service
   kubectl get svc order-service
   kubectl logs -l app=order-service -f
   ```

4. **Access the service** (port-forward):
   ```bash
   kubectl port-forward svc/order-service 3003:3003
   curl http://localhost:3003/health
   ```

5. **Cleanup**:
   ```bash
   kubectl delete -f k8s/order-service.yaml
   kubectl delete -f k8s/order-db.yaml
   kubectl delete -f k8s/order-config.yaml
   ```

## Inter-Service Communication
Order service calls:
- **Catalog**: `POST /v1/products/pricing/resolve` (pricing)
- **Inventory**: `POST /v1/inventory/reserve`, `POST /v1/inventory/release`
- **Payment**: `POST /v1/payments/charge`, `POST /v1/payments/{paymentId}/refund`
- **Shipping**: `POST /v1/shipments`
- **Notification**: `POST /v1/notifications/events`
