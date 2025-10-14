# Azure Files to Gen2 동기화 배포 가이드

> GitHub 저장소: https://github.com/metanetahnsunny/Sync-Azure-File-to-Gen2

---

## 📋 목차

1. [프로젝트 개요](#1-프로젝트-개요)
2. [사전 준비사항](#2-사전-준비사항)
3. [Azure 리소스 생성](#3-azure-리소스-생성)
4. [AKS 클러스터 생성](#4-aks-클러스터-생성)
5. [소스코드 준비](#5-소스코드-준비)
6. [Docker 이미지 빌드 및 푸시](#6-docker-이미지-빌드-및-푸시)
7. [Managed Identity 설정](#7-managed-identity-설정)
8. [Kubernetes 배포](#8-kubernetes-배포)
9. [테스트 및 검증](#9-테스트-및-검증)
10. [최종 확인](#10-최종-확인)

---

## 1. 프로젝트 개요

### 🎯 목적
Azure Files에서 Azure Data Lake Storage Gen2로 로그 파일을 자동 동기화

### 🔑 핵심 기능
- **자동 동기화**: 10분마다 CronJob 실행
- **증분 동기화**: Gen2에 없는 파일만 전송
- **하이브리드 인증**: Files는 Connection String, Gen2는 Managed Identity

### 💡 하이브리드 인증을 사용하는 이유

**왜 모두 Managed Identity를 사용하지 않나요?**

#### Azure Files의 제약사항
```
❌ 문제: Azure Files SDK에서 Managed Identity 사용 시 오류 발생
- 오류 코드: MissingRequiredHeader
- 누락된 헤더: x-ms-file-request-intent
- 원인: Azure Files의 Managed Identity 지원이 아직 제한적
```

#### 최적의 해결책: 하이브리드 인증

| 서비스 | 인증 방식 | 이유 |
|--------|----------|------|
| **Azure Files** | Connection String | MI 지원 제한으로 불가피 |
| **Azure Data Lake Gen2** | Managed Identity | 완벽 지원, 보안 강화 |

#### 보안 개선 효과

**Before (전체 Connection String):**
```yaml
❌ Azure Files: Connection String (Secret 필요)
❌ Gen2: Connection String (Secret 필요)
→ Secret 2개 관리
→ 키 유출 시 보안 위험
→ 수동 키 로테이션 필요
```

**After (하이브리드):**
```yaml
⚠️ Azure Files: Connection String (제약사항)
✅ Gen2: Managed Identity (권장)
→ Secret 1개만 관리
→ Gen2는 키 없이 인증
→ 자동 토큰 관리 (Gen2)
→ Azure AD 감사 추적 (Gen2)
```

#### 향후 개선 방향
```
📌 Azure Files가 Managed Identity 완전 지원 시:
   → Connection String 제거
   → 전체 Managed Identity로 전환
   → Secret 완전 제거 가능
```

---

## 2. 사전 준비사항

### ✅ 필요한 도구
- Azure CLI
- kubectl
- Git
- Azure 구독

### ✅ Azure 로그인

```bash
az login
```

---

## 3. Azure 리소스 생성

### 📦 Step 1: 변수 설정

```bash
# 리소스 그룹 및 위치
RESOURCE_GROUP="rg-log-sync"
LOCATION="koreacentral"

# Storage Account 이름 (고유값 필요)
STORAGE_ACCOUNT_FILES="stlogfiles$(date +%s)"
STORAGE_ACCOUNT_GEN2="stloggen21$(date +%s)"

# 기타 설정
FILE_SHARE_NAME="logs"
CONTAINER_NAME="processed-logs"

echo "FILES Storage Account: $STORAGE_ACCOUNT_FILES"
echo "GEN2 Storage Account: $STORAGE_ACCOUNT_GEN2"
```

> ⚠️ **중요**: Storage Account 이름을 메모해두세요!

---

### 📦 Step 2: 리소스 그룹 생성

```bash
az group create \
  --name $RESOURCE_GROUP \
  --location $LOCATION
```

---

### 📦 Step 3: Azure Files Storage Account 생성

```bash
az storage account create \
  --name $STORAGE_ACCOUNT_FILES \
  --resource-group $RESOURCE_GROUP \
  --location $LOCATION \
  --sku Standard_LRS \
  --kind StorageV2
```

---

### 📦 Step 4: Azure Files Share 생성

```bash
# Storage Key 가져오기
STORAGE_KEY_FILES=$(az storage account keys list \
  --resource-group $RESOURCE_GROUP \
  --account-name $STORAGE_ACCOUNT_FILES \
  --query '[0].value' -o tsv)

# File Share 생성
az storage share create \
  --name $FILE_SHARE_NAME \
  --account-name $STORAGE_ACCOUNT_FILES \
  --account-key $STORAGE_KEY_FILES \
  --quota 100
```

---

### 📦 Step 5: Gen2 Storage Account 생성

```bash
az storage account create \
  --name $STORAGE_ACCOUNT_GEN2 \
  --resource-group $RESOURCE_GROUP \
  --location $LOCATION \
  --sku Standard_LRS \
  --kind StorageV2 \
  --hierarchical-namespace true
```

> 💡 **핵심**: `--hierarchical-namespace true`가 Gen2를 활성화합니다!

---

### 📦 Step 6: Gen2 Container 생성

```bash
# Storage Key 가져오기
STORAGE_KEY_GEN2=$(az storage account keys list \
  --resource-group $RESOURCE_GROUP \
  --account-name $STORAGE_ACCOUNT_GEN2 \
  --query '[0].value' -o tsv)

# Container 생성
az storage container create \
  --name $CONTAINER_NAME \
  --account-name $STORAGE_ACCOUNT_GEN2 \
  --account-key $STORAGE_KEY_GEN2
```

---

## 4. AKS 클러스터 생성

### 🚀 Step 1: ACR 생성

```bash
ACR_NAME="ldapacr"

az acr create \
  --resource-group $RESOURCE_GROUP \
  --name $ACR_NAME \
  --sku Basic
```

---

### 🚀 Step 2: AKS 클러스터 생성

```bash
AKS_NAME="cronjob-sync-aks"
AKS_RESOURCE_GROUP="LDAP_AKS"

# 리소스 그룹 생성
az group create \
  --name $AKS_RESOURCE_GROUP \
  --location $LOCATION

# AKS 클러스터 생성 (Workload Identity 활성화)
az aks create \
  --resource-group $AKS_RESOURCE_GROUP \
  --name $AKS_NAME \
  --node-count 1 \
  --node-vm-size Standard_DS2_v2 \
  --enable-managed-identity \
  --enable-oidc-issuer \
  --enable-workload-identity \
  --attach-acr $ACR_NAME \
  --generate-ssh-keys
```

**소요 시간**: 약 5-10분

---

### 🚀 Step 3: AKS 자격증명 가져오기

```bash
az aks get-credentials \
  --resource-group $AKS_RESOURCE_GROUP \
  --name $AKS_NAME \
  --overwrite-existing
```

**확인:**
```bash
kubectl get nodes
```

---

## 5. 소스코드 준비

### 💻 GitHub에서 클론

```bash
git clone https://github.com/metanetahnsunny/Sync-Azure-File-to-Gen2.git
cd Sync-Azure-File-to-Gen2
```

### 📁 프로젝트 구조

```
Sync-Azure-File-to-Gen2/
├── package.json          # Node.js 의존성
├── index.js             # 동기화 로직
├── Dockerfile           # 컨테이너 이미지
├── cronjob.yaml         # Kubernetes CronJob 설정
├── README.md            # 프로젝트 설명
├── ISSUES.md            # 이슈 및 해결 방법
└── .gitignore           # Git 제외 파일
```

---

## 6. Docker 이미지 빌드 및 푸시

### 🐳 Step 1: npm install

```bash
npm install
```

---

### 🐳 Step 2: ACR에 이미지 빌드 및 푸시

```bash
az acr build \
  --registry $ACR_NAME \
  --image azure-log-sync:latest \
  --file Dockerfile \
  .
```

**소요 시간**: 약 1-2분

---

## 7. Managed Identity 설정

### 🔐 Step 1: Managed Identity 생성

```bash
IDENTITY_NAME="azure-log-sync-identity"

az identity create \
  --name $IDENTITY_NAME \
  --resource-group $RESOURCE_GROUP \
  --location $LOCATION
```

---

### 🔐 Step 2: Identity 정보 저장

```bash
IDENTITY_CLIENT_ID=$(az identity show \
  --name $IDENTITY_NAME \
  --resource-group $RESOURCE_GROUP \
  --query clientId -o tsv)

IDENTITY_PRINCIPAL_ID=$(az identity show \
  --name $IDENTITY_NAME \
  --resource-group $RESOURCE_GROUP \
  --query principalId -o tsv)

echo "Client ID: $IDENTITY_CLIENT_ID"
echo "Principal ID: $IDENTITY_PRINCIPAL_ID"
```

> ⚠️ **중요**: Client ID를 메모해두세요!

---

### 🔐 Step 3: Subscription ID 가져오기

```bash
SUBSCRIPTION_ID=$(az account show --query id -o tsv)
echo "Subscription ID: $SUBSCRIPTION_ID"
```

---

### 🔐 Step 4: RBAC 권한 부여

**Azure Files 권한:**
```bash
az role assignment create \
  --assignee $IDENTITY_PRINCIPAL_ID \
  --role "Storage File Data Privileged Contributor" \
  --scope /subscriptions/$SUBSCRIPTION_ID/resourceGroups/$RESOURCE_GROUP/providers/Microsoft.Storage/storageAccounts/$STORAGE_ACCOUNT_FILES
```

**Gen2 권한 (Managed Identity 사용):**
```bash
az role assignment create \
  --assignee $IDENTITY_PRINCIPAL_ID \
  --role "Storage Blob Data Owner" \
  --scope /subscriptions/$SUBSCRIPTION_ID/resourceGroups/$RESOURCE_GROUP/providers/Microsoft.Storage/storageAccounts/$STORAGE_ACCOUNT_GEN2
```

> 💡 **참고**: 권한 전파에 최대 5분 소요될 수 있습니다.

---

### 🔐 Step 5: OIDC Issuer URL 가져오기

```bash
OIDC_ISSUER=$(az aks show \
  --resource-group $AKS_RESOURCE_GROUP \
  --name $AKS_NAME \
  --query "oidcIssuerProfile.issuerUrl" -o tsv)

echo "OIDC Issuer: $OIDC_ISSUER"
```

---

### 🔐 Step 6: Federated Identity Credential 생성

```bash
az identity federated-credential create \
  --name azure-log-sync-federated-identity \
  --identity-name $IDENTITY_NAME \
  --resource-group $RESOURCE_GROUP \
  --issuer $OIDC_ISSUER \
  --subject system:serviceaccount:default:azure-log-sync-sa
```

---

## 8. Kubernetes 배포

### ☸️ Step 1: Kubernetes Secret 생성

```bash
# Connection String 생성 (Azure Files용)
FILES_CONN_STRING="DefaultEndpointsProtocol=https;AccountName=$STORAGE_ACCOUNT_FILES;AccountKey=$STORAGE_KEY_FILES;EndpointSuffix=core.windows.net"

kubectl create secret generic azure-storage-secrets \
  --from-literal=files-connection-string="$FILES_CONN_STRING"
```

**확인:**
```bash
kubectl get secret azure-storage-secrets
```

---

### ☸️ Step 2: cronjob.yaml 수정

**변수값 확인:**
```bash
echo "IDENTITY_CLIENT_ID: $IDENTITY_CLIENT_ID"
echo "STORAGE_ACCOUNT_FILES: $STORAGE_ACCOUNT_FILES"
echo "STORAGE_ACCOUNT_GEN2: $STORAGE_ACCOUNT_GEN2"
echo "ACR_NAME: $ACR_NAME"
```

**cronjob.yaml 파일 수정:**

> 📝 **편집기로 열어서 다음 값들을 변경하세요:**

```bash
vi cronjob.yaml
```

```yaml
# 변경 필요한 부분:
- image: ${ACR_NAME}.azurecr.io/azure-log-sync:latest
  # → ldapacr.azurecr.io/azure-log-sync:latest

- name: AZURE_FILES_ACCOUNT_NAME
  value: "${STORAGE_ACCOUNT_FILES}"
  # → 실제 값으로 변경

- name: AZURE_GEN2_ACCOUNT_NAME
  value: "${STORAGE_ACCOUNT_GEN2}"
  # → 실제 값으로 변경

- azure.workload.identity/client-id: "${IDENTITY_CLIENT_ID}"
  # → 실제 Client ID로 변경
```

**또는 자동 치환:**

```bash
sed -i "s/\${ACR_NAME}/$ACR_NAME/g" cronjob.yaml
sed -i "s/\${STORAGE_ACCOUNT_FILES}/$STORAGE_ACCOUNT_FILES/g" cronjob.yaml
sed -i "s/\${STORAGE_ACCOUNT_GEN2}/$STORAGE_ACCOUNT_GEN2/g" cronjob.yaml
sed -i "s/\${IDENTITY_CLIENT_ID}/$IDENTITY_CLIENT_ID/g" cronjob.yaml
```

---

### ☸️ Step 3: CronJob 배포

```bash
kubectl apply -f cronjob.yaml
```

**확인:**
```bash
kubectl get cronjob azure-log-sync
kubectl get serviceaccount azure-log-sync-sa
```

**예상 출력:**
```
NAME             SCHEDULE       SUSPEND   ACTIVE   LAST SCHEDULE   AGE
azure-log-sync   */10 * * * *   False     0        <none>          5s
```

---

## 9. 테스트 및 검증

### 🧪 Step 1: 테스트 로그 파일 생성

```bash
echo "2025-10-14 08:00:00 INFO Application started" > /tmp/log1.txt
echo "2025-10-14 09:00:00 WARN Memory usage high" > /tmp/log2.txt
echo "2025-10-14 10:00:00 ERROR Database connection failed" > /tmp/log3.txt
```

---

### 🧪 Step 2: Azure Files에 업로드

```bash
az storage file upload \
  --account-name $STORAGE_ACCOUNT_FILES \
  --account-key $STORAGE_KEY_FILES \
  --share-name logs \
  --source /tmp/log1.txt \
  --path log1.txt

az storage file upload \
  --account-name $STORAGE_ACCOUNT_FILES \
  --account-key $STORAGE_KEY_FILES \
  --share-name logs \
  --source /tmp/log2.txt \
  --path log2.txt

az storage file upload \
  --account-name $STORAGE_ACCOUNT_FILES \
  --account-key $STORAGE_KEY_FILES \
  --share-name logs \
  --source /tmp/log3.txt \
  --path log3.txt
```

**확인:**
```bash
az storage file list \
  --account-name $STORAGE_ACCOUNT_FILES \
  --account-key $STORAGE_KEY_FILES \
  --share-name logs \
  -o table
```

---

### 🧪 Step 3: 수동으로 Job 실행

```bash
kubectl create job --from=cronjob/azure-log-sync manual-test-$(date +%s)
```

---

### 🧪 Step 4: Job 로그 확인

```bash
# Pod 목록 확인
kubectl get pods -l app=azure-log-sync

# 최신 Pod 로그 확인
kubectl logs -l app=azure-log-sync --tail=100
```

**성공 시 예상 출력:**
```
=== 로그 동기화 작업 시작 ===
설정: {
  filesAuth: 'Connection String',
  gen2Auth: 'Managed Identity'
}
Gen2: Managed Identity 사용
Azure Files에서 3개의 파일을 발견했습니다: [ 'log1.txt', 'log2.txt', 'log3.txt' ]
Gen2에서 0개의 파일을 발견했습니다: []
3개의 파일을 동기화합니다

[1/3] 처리 중: log1.txt
✓ log1.txt 동기화 성공

[2/3] 처리 중: log2.txt
✓ log2.txt 동기화 성공

[3/3] 처리 중: log3.txt
✓ log3.txt 동기화 성공

=== 동기화 작업 완료 ===
성공: 3개, 실패: 0개
```

---

### 🧪 Step 5: Gen2에서 파일 확인

```bash
az storage fs file list \
  --account-name $STORAGE_ACCOUNT_GEN2 \
  --account-key $STORAGE_KEY_GEN2 \
  --file-system processed-logs \
  --path logs \
  -o table
```

**예상 출력:**
```
Name           Content Length
-------------  ----------------
logs/log1.txt  134
logs/log2.txt  127
logs/log3.txt  143
```

✅ **성공!** 3개 파일이 모두 동기화되었습니다!

---

### 🧪 Step 6: 증분 동기화 테스트

**4번째 파일 추가:**
```bash
echo "2025-10-14 11:00:00 INFO New session started" > /tmp/log4.txt

az storage file upload \
  --account-name $STORAGE_ACCOUNT_FILES \
  --account-key $STORAGE_KEY_FILES \
  --share-name logs \
  --source /tmp/log4.txt \
  --path log4.txt
```

**Job 재실행:**
```bash
kubectl create job --from=cronjob/azure-log-sync incremental-test-$(date +%s)
```

**로그 확인:**
```bash
kubectl logs -l app=azure-log-sync --tail=50
```

**예상 출력:**
```
Azure Files에서 4개의 파일을 발견했습니다
Gen2에서 3개의 파일을 발견했습니다
1개의 파일을 동기화합니다: [ 'log4.txt' ]

✓ log4.txt 동기화 성공
성공: 1개, 실패: 0개
```

✅ **완벽!** 차이만 동기화되었습니다!

---

### 🧪 Step 7: Workload Identity 검증

```bash
# 최신 Pod 확인
POD_NAME=$(kubectl get pods -l app=azure-log-sync --sort-by=.metadata.creationTimestamp -o jsonpath='{.items[-1].metadata.name}')

# Workload Identity 환경변수 확인
kubectl describe pod $POD_NAME | grep AZURE_
```

**예상 출력:**
```
AZURE_FILES_ACCOUNT_NAME:       stlogfiles...
AZURE_CLIENT_ID:                31a058d6-db92-493f-af55-83f9ecff706d
AZURE_TENANT_ID:                7b79809c-09b9-4baa-ab98-ef8d94c6923f
AZURE_FEDERATED_TOKEN_FILE:     /var/run/secrets/azure/tokens/azure-identity-token
AZURE_AUTHORITY_HOST:           https://login.microsoftonline.com/
```

✅ **Managed Identity 정상 작동!**

---

## 10. 최종 확인

### ✅ 배포 체크리스트

**Azure 리소스:**
- [ ] Storage Account (Files) 생성됨
- [ ] File Share 생성됨
- [ ] Storage Account (Gen2) 생성됨
- [ ] Container 생성됨
- [ ] ACR 생성됨
- [ ] AKS 클러스터 생성됨

**Managed Identity:**
- [ ] User Managed Identity 생성됨
- [ ] Files 권한 부여됨
- [ ] Gen2 권한 부여됨 (Managed Identity용)
- [ ] Federated Identity Credential 생성됨

**Kubernetes:**
- [ ] Secret 생성됨 (Files용)
- [ ] ServiceAccount 생성됨
- [ ] CronJob 배포됨
- [ ] Pod에 MI 환경변수 주입됨

**동작 확인:**
- [ ] 수동 Job 실행 성공
- [ ] 파일 동기화 성공
- [ ] Gen2에 파일 생성 확인
- [ ] 증분 동기화 동작 확인
- [ ] Workload Identity 환경변수 확인

---

### 🎓 핵심 개념 정리

**1. 하이브리드 인증 방식**
```
Azure Files: Connection String
  → Azure Files의 MI 지원 제한으로 불가피
  → x-ms-file-request-intent 헤더 누락 오류 발생

Gen2: Managed Identity
  → 완벽 지원, 키 없이 안전한 인증
  → Azure AD 기반 토큰 자동 관리
  → 감사 추적 및 로테이션 자동화
```

**2. Workload Identity 필수 요소**
- Pod Label: `azure.workload.identity/use: "true"`
- ServiceAccount Annotation: `azure.workload.identity/client-id`
- Federated Identity Credential

**3. 동작 원리**
```
1. CronJob이 10분마다 Pod 생성
2. Webhook이 Pod에 MI 환경변수 주입
3. Azure Files에서 파일 목록 조회 (Connection String)
4. Gen2에서 파일 목록 조회 (Managed Identity)
5. 차이점 발견 → 동기화 수행
```

---

### 📊 보안 개선 효과

| 항목 | 전체 Connection String | 하이브리드 인증 |
|------|----------------------|----------------|
| Azure Files | Connection String | Connection String |
| Gen2 | Connection String | **Managed Identity** ✅ |
| 관리할 Secret | 2개 | 1개 |
| 키 로테이션 | 수동 (Files + Gen2) | 수동 (Files) + 자동 (Gen2) |
| 감사 추적 | 제한적 | Azure AD 통합 (Gen2) |
| 키 유출 위험 | 높음 | 중간 (Gen2는 안전) |

---

### 🔮 향후 개선 방향

**Azure Files의 Managed Identity 완전 지원 시:**
```yaml
✅ Azure Files: Managed Identity
✅ Gen2: Managed Identity
→ Secret 완전 제거
→ 전체 키리스(Keyless) 인증
→ 최고 수준의 보안
```

---

## 📚 참고 자료

- **GitHub 저장소**: https://github.com/metanetahnsunny/Sync-Azure-File-to-Gen2
- **Azure Workload Identity**: https://azure.github.io/azure-workload-identity/
- **Azure Files**: https://docs.microsoft.com/azure/storage/files/
- **Azure Data Lake Gen2**: https://docs.microsoft.com/azure/storage/blobs/data-lake-storage-introduction

---

## 🎉 완료!

이제 다음 기능이 작동하는 시스템이 구축되었습니다:

- ⏰ **10분마다 자동 실행**
- 🔒 **Gen2는 Managed Identity로 보안 강화**
- 📊 **차이만 동기화하여 효율적**
- 📝 **상세한 로그로 추적 가능**
- 🔄 **Azure Files MI 지원 시 즉시 전환 가능**

---

**Last Updated**: 2025-10-14
**Repository**: https://github.com/metanetahnsunny/Sync-Azure-File-to-Gen2
**License**: MIT
