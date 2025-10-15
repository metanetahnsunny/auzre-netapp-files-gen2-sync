# Azure Log Sync (v2.0.0)

Azure Files에서 Azure Data Lake Storage Gen2로 로그 파일을 동기화하는 엔터프라이즈급 Node.js 애플리케이션입니다.

## 주요 기능

### 핵심 기능
- ✅ Azure Files에서 파일 목록 조회
- ✅ Azure Data Lake Storage Gen2에서 파일 목록 조회
- ✅ Gen2에 없는 새로운 파일만 동기화 (증분 동기화)
- ✅ AKS CronJob으로 10분마다 자동 실행

### 엔터프라이즈 기능 (v2.0.0)
- 🚀 **메모리 효율적 스트리밍**: 4MB 청크 단위 처리로 대용량 파일 안전 처리
- ⚡ **병렬 처리**: 최대 5개 파일 동시 처리 (속도 5배 향상)
- 🔄 **재시도 로직**: 지수 백오프를 사용한 자동 재시도 (최대 3회)
- 📊 **구조화된 JSON 로깅**: 로그 집계 도구와 쉽게 통합
- 🛡️ **Circuit Breaker**: 연속 실패 시 자동 중단으로 리소스 보호
- 📈 **진행률 추적**: 실시간 처리 상태 및 상세 통계

## 요구사항

- Node.js 20+ (로컬 실행 시)
- Azure Storage Account (Files)
- Azure Storage Account (Gen2, hierarchical namespace 활성화)
- Azure Kubernetes Service (AKS) - Kubernetes 배포 시
- Azure Container Registry (ACR) - Kubernetes 배포 시

## 빠른 시작 (로컬 실행)

### 1. 저장소 클론 및 의존성 설치

```bash
# 저장소 클론
git clone https://github.com/metanetahnsunny/Sync-Azure-File-to-Gen2.git
cd Sync-Azure-File-to-Gen2

# 의존성 설치
npm install
```

### 2. 환경 변수 설정

```bash
# .env.example을 .env로 복사
cp .env.example .env

# .env 파일을 편집하여 실제 값으로 변경
nano .env  # 또는 원하는 에디터 사용
```

**.env 파일 예시**:
```bash
# Azure Files 설정 (소스)
AZURE_FILES_ACCOUNT_NAME=mystorageaccount
AZURE_FILES_SHARE_NAME=logs
AZURE_FILES_DIRECTORY=
AZURE_FILES_CONNECTION_STRING=DefaultEndpointsProtocol=https;AccountName=mystorageaccount;AccountKey=xxxxx;EndpointSuffix=core.windows.net

# Azure Data Lake Gen2 설정 (대상)
AZURE_GEN2_ACCOUNT_NAME=mygen2account
AZURE_GEN2_FILESYSTEM_NAME=processed-logs
AZURE_GEN2_TARGET_PATH=logs

# 로컬 실행 시 Connection String 사용
GEN2_USE_MANAGED_IDENTITY=false
AZURE_GEN2_CONNECTION_STRING=DefaultEndpointsProtocol=https;AccountName=mygen2account;AccountKey=xxxxx;EndpointSuffix=core.windows.net

# 엔터프라이즈 설정 (선택사항, 기본값 사용 가능)
CONCURRENCY=5
MAX_RETRIES=3
CHUNK_SIZE=4
CIRCUIT_BREAKER_THRESHOLD=10
```

### 3. 실행

```bash
# 동기화 실행
node index.js
```

**출력 예시**:
```json
{"timestamp":"2025-10-14T17:24:43.193Z","level":"info","message":"Sync job started","config":{"concurrency":5,"maxRetries":3,"chunkSize":"4MB"}}
{"timestamp":"2025-10-14T17:24:44.116Z","level":"info","message":"Sync job statistics","totalFiles":1,"successCount":1,"failCount":0,"totalMB":"0.01","durationSeconds":"0.92","throughputMBps":"0.01"}
```

## Connection String 가져오기

### Azure Portal 사용
1. Azure Portal에서 Storage Account로 이동
2. **Security + networking** → **Access keys** 클릭
3. **Connection string** 값 복사

### Azure CLI 사용
```bash
# Azure Files Connection String
az storage account show-connection-string \
  --name <FILES_STORAGE_ACCOUNT> \
  --resource-group <RESOURCE_GROUP> \
  --query connectionString -o tsv

# Gen2 Connection String
az storage account show-connection-string \
  --name <GEN2_STORAGE_ACCOUNT> \
  --resource-group <RESOURCE_GROUP> \
  --query connectionString -o tsv
```

## Kubernetes 배포

### 2. Docker 이미지 빌드 및 푸시

```bash
# ACR 로그인
az acr login --name <YOUR_ACR_NAME>

# Docker 이미지 빌드
docker build -t <YOUR_ACR_NAME>.azurecr.io/azure-log-sync:latest .

# 이미지 푸시
docker push <YOUR_ACR_NAME>.azurecr.io/azure-log-sync:latest
```

### 3. Managed Identity 설정

#### 3.1 User Managed Identity 생성

```bash
az identity create \
  --name azure-log-sync-identity \
  --resource-group <YOUR_RESOURCE_GROUP> \
  --location <YOUR_LOCATION>
```

#### 3.2 Storage Account에 권한 부여

```bash
# Identity의 Principal ID 가져오기
IDENTITY_PRINCIPAL_ID=$(az identity show \
  --name azure-log-sync-identity \
  --resource-group <YOUR_RESOURCE_GROUP> \
  --query principalId -o tsv)

# Azure Files에 대한 권한 (Storage File Data SMB Share Contributor)
az role assignment create \
  --assignee $IDENTITY_PRINCIPAL_ID \
  --role "Storage File Data SMB Share Contributor" \
  --scope /subscriptions/<SUBSCRIPTION_ID>/resourceGroups/<RESOURCE_GROUP>/providers/Microsoft.Storage/storageAccounts/<FILES_STORAGE_ACCOUNT>

# Gen2에 대한 권한 (Storage Blob Data Contributor)
az role assignment create \
  --assignee $IDENTITY_PRINCIPAL_ID \
  --role "Storage Blob Data Contributor" \
  --scope /subscriptions/<SUBSCRIPTION_ID>/resourceGroups/<RESOURCE_GROUP>/providers/Microsoft.Storage/storageAccounts/<GEN2_STORAGE_ACCOUNT>
```

#### 3.3 AKS에서 Workload Identity 활성화

```bash
# AKS 클러스터에서 Workload Identity 활성화
az aks update \
  --resource-group <YOUR_RESOURCE_GROUP> \
  --name <YOUR_AKS_CLUSTER> \
  --enable-oidc-issuer \
  --enable-workload-identity

# OIDC Issuer URL 가져오기
OIDC_ISSUER=$(az aks show \
  --resource-group <YOUR_RESOURCE_GROUP> \
  --name <YOUR_AKS_CLUSTER> \
  --query "oidcIssuerProfile.issuerUrl" -o tsv)

# Federated Identity Credential 생성
az identity federated-credential create \
  --name azure-log-sync-federated-identity \
  --identity-name azure-log-sync-identity \
  --resource-group <YOUR_RESOURCE_GROUP> \
  --issuer $OIDC_ISSUER \
  --subject system:serviceaccount:default:azure-log-sync-sa
```

### 4. Kubernetes CronJob 배포

#### 4.1 cronjob.yaml 파일 수정

`cronjob.yaml` 파일에서 다음 값들을 수정하세요:

- `<YOUR_ACR_NAME>`: Azure Container Registry 이름
- `<YOUR_MANAGED_IDENTITY_CLIENT_ID>`: Managed Identity의 Client ID
- 환경 변수 값들 (스토리지 계정 이름, 공유/파일시스템 이름 등)

#### 4.2 배포

```bash
# CronJob 배포
kubectl apply -f cronjob.yaml

# CronJob 상태 확인
kubectl get cronjob azure-log-sync

# 수동으로 Job 실행 (테스트용)
kubectl create job --from=cronjob/azure-log-sync azure-log-sync-manual-test

# Job 로그 확인
kubectl logs -l app=azure-log-sync
```

## Connection String 방식 사용 (대안)

Managed Identity 대신 Connection String을 사용하려면:

### 1. Secret 생성

```bash
kubectl create secret generic azure-storage-secrets \
  --from-literal=files-connection-string="<YOUR_FILES_CONNECTION_STRING>" \
  --from-literal=gen2-connection-string="<YOUR_GEN2_CONNECTION_STRING>"
```

### 2. cronjob.yaml 수정

`cronjob.yaml`의 주석 처리된 환경 변수 부분의 주석을 해제하고, `AUTH_METHOD`를 `connection-string`으로 변경하세요.

## 환경 변수 레퍼런스

### 필수 변수

| 변수명 | 설명 | 예시 |
|--------|------|------|
| `AZURE_FILES_ACCOUNT_NAME` | Azure Files Storage Account 이름 | `mystorageaccount` |
| `AZURE_FILES_SHARE_NAME` | Azure Files Share 이름 | `logs` |
| `AZURE_FILES_CONNECTION_STRING` | Azure Files 연결 문자열 | `DefaultEndpointsProtocol=https;...` |
| `AZURE_GEN2_ACCOUNT_NAME` | Gen2 Storage Account 이름 | `mygen2account` |
| `AZURE_GEN2_FILESYSTEM_NAME` | Gen2 파일시스템(컨테이너) 이름 | `processed-logs` |

### 인증 관련 변수

| 변수명 | 설명 | 기본값 |
|--------|------|--------|
| `GEN2_USE_MANAGED_IDENTITY` | Gen2에 Managed Identity 사용 여부 | `false` (로컬), `true` (K8s) |
| `AZURE_GEN2_CONNECTION_STRING` | Gen2 연결 문자열 (MI 미사용 시 필수) | - |

### 선택 변수

| 변수명 | 설명 | 기본값 |
|--------|------|--------|
| `AZURE_FILES_DIRECTORY` | Azure Files 내 디렉토리 경로 | `""` (루트) |
| `AZURE_GEN2_TARGET_PATH` | Gen2 내 대상 경로 | `logs` |
| `CONCURRENCY` | 동시 처리 파일 수 | `5` |
| `MAX_RETRIES` | 최대 재시도 횟수 | `3` |
| `INITIAL_RETRY_DELAY` | 초기 재시도 지연 (ms) | `1000` |
| `CHUNK_SIZE` | 청크 크기 (MB) | `4` |
| `CIRCUIT_BREAKER_THRESHOLD` | 연속 실패 임계값 | `10` |

## 동작 방식

1. Azure Files의 지정된 Share/디렉토리에서 파일 목록 조회
2. Azure Data Lake Gen2의 지정된 경로에서 파일 목록 조회
3. Gen2에 없는 파일들만 필터링
4. 각 파일을 Azure Files에서 다운로드
5. Gen2의 지정된 경로에 업로드
6. 성공/실패 결과 출력

## 모니터링

```bash
# CronJob 상태 확인
kubectl get cronjob azure-log-sync

# 최근 Job 목록 확인
kubectl get jobs -l app=azure-log-sync

# 특정 Job의 로그 확인
kubectl logs job/azure-log-sync-<timestamp>

# 실패한 Job 확인
kubectl get jobs -l app=azure-log-sync --field-selector status.successful=0
```

## 문제 해결

### 권한 오류

```
Error: This request is not authorized to perform this operation.
```

해결: Managed Identity에 적절한 RBAC 역할이 부여되었는지 확인

### 파일시스템/Share가 없는 경우

애플리케이션이 자동으로 Gen2 파일시스템을 생성하지만, Azure Files Share는 미리 생성되어 있어야 합니다.

```bash
# Azure Files Share 생성
az storage share create \
  --name logs \
  --account-name <YOUR_FILES_ACCOUNT>
```

## 라이센스

MIT
