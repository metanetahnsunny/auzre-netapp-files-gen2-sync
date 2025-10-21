# Azure NetApp Files → Gen2 동기화 배포 가이드

## 📋 전제 조건

고객사 환경에 이미 존재하는 리소스:
- ✅ Azure Kubernetes Service (AKS) 클러스터
- ✅ Azure Container Registry (ACR)
- ✅ Azure NetApp Files (NFS 볼륨)
- ✅ Azure Data Lake Storage Gen2 (목적지)
- ✅ NetApp Files PV/PVC (AKS에 이미 구성됨)

필요한 권한:
- AKS에 대한 kubectl 접근 권한
- ACR에 이미지 푸시 권한
- Azure 리소스 생성 권한 (Managed Identity, RBAC)

---

## 📦 1. 소스 코드 준비

### 필요한 파일:
```
azure-log-sync/
├── index.js           # 동기화 로직
├── package.json       # 의존성
├── package-lock.json
└── Dockerfile         # 컨테이너 이미지
```

### 파일 확인:
```bash
ls -l index.js package.json Dockerfile
```

---

## 🐳 2. 컨테이너 이미지 빌드 및 푸시

### 2.1 ACR 로그인
```bash
# ACR 이름 설정
ACR_NAME="your-acr-name"

# ACR 로그인
az acr login --name $ACR_NAME
```

### 2.2 이미지 빌드 및 푸시
```bash
# 방법 1: ACR Build (권장)
az acr build \
  --registry $ACR_NAME \
  --image azure-log-sync:v3.1.0 \
  --file Dockerfile \
  .

# 방법 2: 로컬 빌드
docker build -t $ACR_NAME.azurecr.io/azure-log-sync:v3.1.0 .
docker push $ACR_NAME.azurecr.io/azure-log-sync:v3.1.0
```

### 2.3 이미지 확인
```bash
az acr repository show-tags \
  --name $ACR_NAME \
  --repository azure-log-sync \
  --output table
```

---

## 🔑 3. Managed Identity 생성

### 3.1 User-Assigned Managed Identity 생성
```bash
# 환경 변수 설정
RG="your-resource-group"
MI_NAME="mi-log-sync"
LOCATION="koreacentral"  # 또는 고객사 리전

# Managed Identity 생성
az identity create \
  --resource-group $RG \
  --name $MI_NAME \
  --location $LOCATION

# Client ID 및 Principal ID 가져오기
MI_CLIENT_ID=$(az identity show --resource-group $RG --name $MI_NAME --query clientId -o tsv)
MI_PRINCIPAL_ID=$(az identity show --resource-group $RG --name $MI_NAME --query principalId -o tsv)

echo "Client ID: $MI_CLIENT_ID"
echo "Principal ID: $MI_PRINCIPAL_ID"
```

### 3.2 Gen2 Storage 권한 부여
```bash
# Gen2 Storage Account 정보
GEN2_STORAGE="your-gen2-storage-account"
SUBSCRIPTION_ID=$(az account show --query id -o tsv)

# Storage Blob Data Contributor 역할 할당
az role assignment create \
  --assignee $MI_PRINCIPAL_ID \
  --role "Storage Blob Data Contributor" \
  --scope "/subscriptions/$SUBSCRIPTION_ID/resourceGroups/$RG/providers/Microsoft.Storage/storageAccounts/$GEN2_STORAGE"

echo "✅ RBAC 권한 부여 완료"
```

---

## 🔐 4. Workload Identity 설정

### 4.1 AKS OIDC Issuer URL 가져오기
```bash
# AKS 클러스터 이름
AKS_NAME="your-aks-cluster"

# OIDC Issuer 가져오기
OIDC_ISSUER=$(az aks show \
  --resource-group $RG \
  --name $AKS_NAME \
  --query "oidcIssuerProfile.issuerUrl" -o tsv)

echo "OIDC Issuer: $OIDC_ISSUER"

# Workload Identity가 활성화되어 있는지 확인
az aks show --resource-group $RG --name $AKS_NAME \
  --query "oidcIssuerProfile.enabled" -o tsv
# 결과가 "true"여야 함
```

### 4.2 Federated Identity Credential 생성
```bash
az identity federated-credential create \
  --name aks-federated-credential \
  --identity-name $MI_NAME \
  --resource-group $RG \
  --issuer $OIDC_ISSUER \
  --subject system:serviceaccount:default:azure-log-sync-sa \
  --audience api://AzureADTokenExchange

echo "✅ Federated Credential 생성 완료"
```

---

## ☸️ 5. Kubernetes 리소스 배포

### 5.1 kubectl 설정
```bash
az aks get-credentials \
  --resource-group $RG \
  --name $AKS_NAME \
  --overwrite-existing

# 연결 확인
kubectl get nodes
```

### 5.2 고객사 NetApp PVC 확인
```bash
# 기존 PVC 목록 확인
kubectl get pvc

# 예시 출력:
# NAME                STATUS   VOLUME        CAPACITY
# netapp-logs-pvc     Bound    netapp-pv     100Gi
```

**중요**: 고객사의 실제 PVC 이름을 확인하세요!

### 5.3 CronJob YAML 생성

`cronjob-production.yaml` 파일 생성:

```yaml
apiVersion: batch/v1
kind: CronJob
metadata:
  name: azure-log-sync
  namespace: default
spec:
  # 스케줄: 매 10분마다 실행 (고객사 요구사항에 맞게 조정)
  schedule: "*/10 * * * *"
  successfulJobsHistoryLimit: 3
  failedJobsHistoryLimit: 3
  concurrencyPolicy: Forbid
  jobTemplate:
    spec:
      template:
        metadata:
          labels:
            app: azure-log-sync
            azure.workload.identity/use: "true"
        spec:
          restartPolicy: OnFailure
          serviceAccountName: azure-log-sync-sa
          containers:
          - name: log-sync
            image: <ACR_NAME>.azurecr.io/azure-log-sync:v3.1.0
            imagePullPolicy: Always
            env:
            # NetApp Files 마운트 경로
            - name: NETAPP_MOUNT_PATH
              value: "/mnt/netapp-logs"
            
            # Gen2 Storage 설정
            - name: AZURE_GEN2_ACCOUNT_NAME
              value: "<GEN2_STORAGE_ACCOUNT_NAME>"
            - name: AZURE_GEN2_FILESYSTEM_NAME
              value: "processed-logs"        # Gen2 파일시스템 이름
            - name: AZURE_GEN2_TARGET_PATH
              value: "logs"                  # Gen2 내 목적지 경로
            
            # 인증 설정
            - name: GEN2_USE_MANAGED_IDENTITY
              value: "true"
            
            # 성능 설정 (필요시 조정)
            - name: CONCURRENCY
              value: "5"      # 동시 업로드 파일 수
            - name: MAX_RETRIES
              value: "3"      # 재시도 횟수
            - name: CHUNK_SIZE
              value: "4"      # 청크 크기 (MB)
            - name: CIRCUIT_BREAKER_THRESHOLD
              value: "10"     # 연속 실패 임계값
            
            volumeMounts:
            - name: netapp-logs
              mountPath: /mnt/netapp-logs
              readOnly: true
            
            resources:
              requests:
                memory: "256Mi"
                cpu: "200m"
              limits:
                memory: "512Mi"
                cpu: "500m"
          
          volumes:
          - name: netapp-logs
            persistentVolumeClaim:
              claimName: <CUSTOMER_PVC_NAME>    # 고객사 PVC 이름
---
apiVersion: v1
kind: ServiceAccount
metadata:
  name: azure-log-sync-sa
  namespace: default
  annotations:
    azure.workload.identity/client-id: "<MI_CLIENT_ID>"
  labels:
    azure.workload.identity/use: "true"
```

### 5.4 YAML 파일 수정

**반드시 수정해야 할 값:**

```bash
# 1. ACR 이름
sed -i "s|<ACR_NAME>|$ACR_NAME|g" cronjob-production.yaml

# 2. Gen2 Storage Account 이름
sed -i "s|<GEN2_STORAGE_ACCOUNT_NAME>|$GEN2_STORAGE|g" cronjob-production.yaml

# 3. Managed Identity Client ID
sed -i "s|<MI_CLIENT_ID>|$MI_CLIENT_ID|g" cronjob-production.yaml

# 4. 고객사 PVC 이름 (수동으로 확인 필요!)
CUSTOMER_PVC_NAME="netapp-logs-pvc"  # 실제 PVC 이름으로 변경
sed -i "s|<CUSTOMER_PVC_NAME>|$CUSTOMER_PVC_NAME|g" cronjob-production.yaml
```

### 5.5 배포
```bash
# YAML 검증
kubectl apply --dry-run=client -f cronjob-production.yaml

# 실제 배포
kubectl apply -f cronjob-production.yaml

# 배포 확인
kubectl get cronjob
kubectl get serviceaccount azure-log-sync-sa
```

---

## 🧪 6. 테스트 및 검증

### 6.1 수동 테스트 실행
```bash
# CronJob에서 즉시 Job 생성
kubectl create job manual-test-1 --from=cronjob/azure-log-sync

# Job 상태 확인
kubectl get jobs
kubectl get pods -l job-name=manual-test-1

# Pod 로그 확인
POD_NAME=$(kubectl get pods -l job-name=manual-test-1 -o jsonpath='{.items[0].metadata.name}')
kubectl logs $POD_NAME -f
```

### 6.2 로그 확인 포인트

**성공 로그 예시:**
```json
{"level":"info","message":"Sync job started"}
{"level":"info","message":"Listing files from NetApp Files recursively"}
{"level":"info","message":"Files listed from NetApp Files","count":150}
{"level":"info","message":"Processing file","relativePath":"app1/2024/access.log"}
{"level":"info","message":"File sync completed","relativePath":"app1/2024/access.log"}
{"level":"info","message":"Sync job completed successfully"}
```

**실패 시 확인 사항:**
- Workload Identity 인증 실패: `DefaultAzureCredential failed`
- PVC 마운트 실패: `Failed to list files from NetApp Files`
- Gen2 권한 오류: `This request is not authorized`

### 6.3 Gen2에 파일 확인
```bash
# Gen2에 업로드된 파일 확인
az storage fs file list \
  --file-system processed-logs \
  --path logs \
  --account-name $GEN2_STORAGE \
  --auth-mode key \
  --query "[].name" -o table
```

---

## 🔧 7. 문제 해결

### 문제 1: Pod가 Pending 상태
```bash
kubectl describe pod <POD_NAME>

# 확인 사항:
# - PVC가 Bound 상태인지 확인
# - Node에 충분한 리소스가 있는지 확인
```

### 문제 2: Workload Identity 인증 실패
```bash
# ServiceAccount 확인
kubectl get sa azure-log-sync-sa -o yaml

# Federated Credential 확인
az identity federated-credential show \
  --name aks-federated-credential \
  --identity-name $MI_NAME \
  --resource-group $RG

# 확인 사항:
# - Client ID가 올바른지
# - OIDC Issuer가 일치하는지
# - Subject가 "system:serviceaccount:default:azure-log-sync-sa"인지
```

### 문제 3: Gen2 업로드 실패
```bash
# RBAC 권한 확인
az role assignment list \
  --assignee $MI_PRINCIPAL_ID \
  --scope "/subscriptions/$SUBSCRIPTION_ID/resourceGroups/$RG/providers/Microsoft.Storage/storageAccounts/$GEN2_STORAGE"

# 확인 사항:
# - "Storage Blob Data Contributor" 역할이 할당되어 있는지
# - Managed Identity가 활성화되어 있는지
```

### 문제 4: NetApp 마운트 실패
```bash
# PVC 상태 확인
kubectl describe pvc <CUSTOMER_PVC_NAME>

# Pod의 이벤트 확인
kubectl describe pod <POD_NAME>

# 확인 사항:
# - PVC가 Bound 상태인지
# - NetApp 볼륨이 정상인지
# - 네트워크 연결이 정상인지
```

---

## 📊 8. 모니터링

### 8.1 CronJob 실행 내역
```bash
# 최근 Job 목록
kubectl get jobs -l app=azure-log-sync

# 성공/실패 확인
kubectl get jobs -l app=azure-log-sync \
  -o jsonpath='{range .items[*]}{.metadata.name}{"\t"}{.status.succeeded}{"\t"}{.status.failed}{"\n"}{end}'
```

### 8.2 로그 집계
```bash
# 최근 성공한 Job의 로그
LATEST_POD=$(kubectl get pods -l app=azure-log-sync --sort-by=.metadata.creationTimestamp -o jsonpath='{.items[-1].metadata.name}')
kubectl logs $LATEST_POD | grep "Sync job statistics"
```

---

## 🎯 9. 운영 체크리스트

### 배포 전:
- [ ] ACR에 이미지 푸시 완료
- [ ] Managed Identity 생성 완료
- [ ] Gen2 RBAC 권한 부여 완료
- [ ] Federated Credential 생성 완료
- [ ] 고객사 NetApp PVC 이름 확인
- [ ] Gen2 Storage Account 이름 확인

### 배포 후:
- [ ] CronJob 정상 생성 확인
- [ ] 수동 테스트 Job 성공
- [ ] Gen2에 파일 업로드 확인
- [ ] 디렉터리 구조 보존 확인
- [ ] 로그에 에러 없음

### 운영 중:
- [ ] 주기적으로 Failed Job 확인
- [ ] Gen2 용량 모니터링
- [ ] 동기화 지연 시간 확인

---

## 📞 지원

문제 발생 시 다음 정보를 포함하여 문의:
1. Pod 로그: `kubectl logs <POD_NAME>`
2. Pod 상태: `kubectl describe pod <POD_NAME>`
3. Job 상태: `kubectl describe job <JOB_NAME>`
4. Gen2 오류 메시지

---

## 🔄 업데이트

### 코드 업데이트 시:
```bash
# 1. 새 버전으로 이미지 빌드
az acr build \
  --registry $ACR_NAME \
  --image azure-log-sync:v3.2.0 \
  .

# 2. CronJob YAML 이미지 태그 변경
# 3. 재배포
kubectl apply -f cronjob-production.yaml

# 4. 기존 Job 삭제 (선택사항)
kubectl delete jobs -l app=azure-log-sync
```

---

## 부록: 환경 변수 설정 참고

### 경로 설정:
```yaml
NETAPP_MOUNT_PATH: "/mnt/netapp-logs"     # NetApp이 마운트될 Pod 내부 경로
AZURE_GEN2_TARGET_PATH: "logs"            # Gen2 내 루트 경로
```

**동작 예시:**
```
NetApp: /mnt/netapp-logs/app1/2024/01/access.log
Gen2:   logs/app1/2024/01/access.log
                ↑ 디렉터리 구조 자동 유지
```

### 스케줄 설정:
```yaml
schedule: "*/10 * * * *"    # 10분마다
schedule: "0 * * * *"       # 매 시간
schedule: "0 0 * * *"       # 매일 자정
schedule: "0 2 * * *"       # 매일 새벽 2시
```
