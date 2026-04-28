# Order Service

ECI Order orchestrator implementing Reserve -> Pay -> Ship flow.

## Features
- Idempotent `POST /v1/orders`
- Pricing fetch from Catalog service
- Inventory reserve/release orchestration
- Payment charge/refund orchestration
- Shipment creation and callback handling
- Totals signature hashing + banker rounding

## Endpoints
- `POST /v1/orders`
- `GET /v1/orders`
- `GET /v1/orders/{orderId}`
- `POST /v1/orders/{orderId}/cancel`
- `POST /v1/orders/{orderId}/events/payment`
- `POST /v1/orders/{orderId}/events/shipment`

## Kubernetes
- `k8s/order-config.yaml`
- `k8s/order-db.yaml`
- `k8s/order-service.yaml`
