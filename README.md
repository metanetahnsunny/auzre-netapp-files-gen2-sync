# Azure Log Sync

Azure Files에서 Azure Data Lake Storage Gen2로 로그 파일을 동기화하는 Node.js 애플리케이션입니다.

## 기능

- Azure Files에서 파일 목록 조회
- Azure Data Lake Storage Gen2에서 파일 목록 조회
- Gen2에 없는 새로운 파일만 동기화
- AKS CronJob으로 10분마다 자동 실행

## 요구사항

- Node.js 18+
- Azure Storage Account (Files)
- Azure Storage Account (Gen2)
- Azure Kubernetes Service (AKS)
- Azure Container Registry (ACR)

## 설치 및 배포

### 1. 로컬 테스트

```bash
# 의존성 설치
npm install

# 환경 변수 설정
export AZURE_FILES_ACCOUNT_NAME="your-files-account"
export AZURE_FILES_SHARE_NAME="logs"
export AZURE_FILES_DIRECTORY=""
export AZURE_GEN2_ACCOUNT_NAME="your-gen2-account"
export AZURE_GEN2_FILESYSTEM_NAME="logs"
export AZURE_GEN2_TARGET_PATH="logs"
export AUTH_METHOD="managed-identity"

# 실행
node index.js
```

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

## 환경 변수

| 변수명 | 설명 | 필수 | 기본값 |
|--------|------|------|--------|
| `AZURE_FILES_ACCOUNT_NAME` | Azure Files Storage Account 이름 | O | - |
| `AZURE_FILES_SHARE_NAME` | Azure Files Share 이름 | O | - |
| `AZURE_FILES_DIRECTORY` | Azure Files 내 디렉토리 경로 | X | "" (루트) |
| `AZURE_GEN2_ACCOUNT_NAME` | Gen2 Storage Account 이름 | O | - |
| `AZURE_GEN2_FILESYSTEM_NAME` | Gen2 파일시스템(컨테이너) 이름 | O | - |
| `AZURE_GEN2_TARGET_PATH` | Gen2 내 대상 경로 | X | "logs" |
| `AUTH_METHOD` | 인증 방식 (managed-identity/connection-string) | X | "managed-identity" |
| `AZURE_FILES_CONNECTION_STRING` | Azure Files 연결 문자열 | △ | - |
| `AZURE_GEN2_CONNECTION_STRING` | Gen2 연결 문자열 | △ | - |

△ `AUTH_METHOD`가 `connection-string`일 때 필수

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
