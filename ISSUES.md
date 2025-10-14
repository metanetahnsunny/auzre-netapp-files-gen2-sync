# Issues & Solutions

## Issue #1: Managed Identity 인증 방식 적용

### 문제 상황
초기 구현에서는 Azure Files와 Gen2 모두 Connection String을 사용했으나, 보안 강화를 위해 Managed Identity 방식으로 전환 필요

### 발견된 제약사항

#### 1. Azure Files의 Managed Identity 제한
- **문제**: Azure Files SDK에서 Managed Identity 사용 시 `x-ms-file-request-intent` 헤더 누락 오류 발생
- **오류 메시지**: `MissingRequiredHeader: An HTTP header that's mandatory for this request is not specified`
- **원인**: Azure Files의 Managed Identity 지원이 제한적
- **해결**: Azure Files는 Connection String 방식 유지

#### 2. Workload Identity Webhook 설정 누락
- **문제**: Pod에 Managed Identity 환경변수가 주입되지 않음
- **원인**: Pod Template에 `azure.workload.identity/use: "true"` 레이블 누락
- **해결**: CronJob의 Pod Template에 레이블 추가 필요

### 최종 솔루션: 하이브리드 인증 방식

#### 인증 구성
- **Azure Files**: Connection String (제약사항으로 인해 유지)
- **Azure Data Lake Gen2**: Managed Identity (권장 방식)

#### 코드 변경사항

**1. index.js 수정**
```javascript
// Before: 단일 인증 방식
const authMethod = process.env.AUTH_METHOD || 'managed-identity';

// After: 서비스별 인증 방식
const config = {
  filesConnectionString: process.env.AZURE_FILES_CONNECTION_STRING,
  gen2UseManagedIdentity: process.env.GEN2_USE_MANAGED_IDENTITY !== 'false',
};

// Azure Files: 항상 Connection String
function createFilesClient() {
  return ShareServiceClient.fromConnectionString(config.filesConnectionString);
}

// Gen2: Managed Identity 우선
function createGen2Client() {
  if (config.gen2UseManagedIdentity) {
    const credential = new DefaultAzureCredential();
    return new DataLakeServiceClient(accountUrl, credential);
  }
}
```

**2. cronjob.yaml 수정**
```yaml
# Pod Template에 필수 레이블 추가
metadata:
  labels:
    app: azure-log-sync
    azure.workload.identity/use: "true"  # 🔑 핵심!

# 환경변수 설정
env:
  # Azure Files: Connection String
  - name: AZURE_FILES_CONNECTION_STRING
    valueFrom:
      secretKeyRef:
        name: azure-storage-secrets
        key: files-connection-string

  # Gen2: Managed Identity 사용
  - name: GEN2_USE_MANAGED_IDENTITY
    value: "true"
```

### 필수 설정 요소

#### 1. Managed Identity 생성
```bash
az identity create \
  --name azure-log-sync-identity \
  --resource-group rg-log-sync \
  --location koreacentral
```

#### 2. RBAC 권한 부여
```bash
# Azure Files: Storage File Data Privileged Contributor
az role assignment create \
  --assignee <IDENTITY_PRINCIPAL_ID> \
  --role "Storage File Data Privileged Contributor" \
  --scope /subscriptions/<SUB_ID>/resourceGroups/<RG>/providers/Microsoft.Storage/storageAccounts/<FILES_ACCOUNT>

# Gen2: Storage Blob Data Owner
az role assignment create \
  --assignee <IDENTITY_PRINCIPAL_ID> \
  --role "Storage Blob Data Owner" \
  --scope /subscriptions/<SUB_ID>/resourceGroups/<RG>/providers/Microsoft.Storage/storageAccounts/<GEN2_ACCOUNT>
```

#### 3. Federated Identity Credential 생성
```bash
az identity federated-credential create \
  --name azure-log-sync-federated-identity \
  --identity-name azure-log-sync-identity \
  --resource-group rg-log-sync \
  --issuer <OIDC_ISSUER_URL> \
  --subject system:serviceaccount:default:azure-log-sync-sa
```

#### 4. ServiceAccount 설정
```yaml
apiVersion: v1
kind: ServiceAccount
metadata:
  name: azure-log-sync-sa
  annotations:
    azure.workload.identity/client-id: "<MANAGED_IDENTITY_CLIENT_ID>"
  labels:
    azure.workload.identity/use: "true"
```

### 검증 방법

#### Workload Identity 환경변수 확인
```bash
kubectl describe pod <POD_NAME> | grep AZURE_

# 예상 출력:
# AZURE_CLIENT_ID:           31a058d6-db92-493f-af55-83f9ecff706d
# AZURE_TENANT_ID:           7b79809c-09b9-4baa-ab98-ef8d94c6923f
# AZURE_FEDERATED_TOKEN_FILE: /var/run/secrets/azure/tokens/azure-identity-token
# AZURE_AUTHORITY_HOST:      https://login.microsoftonline.com/
```

#### 동기화 로그 확인
```bash
kubectl logs <POD_NAME>

# 성공 시 출력:
# filesAuth: 'Connection String'
# gen2Auth: 'Managed Identity'
# Gen2: Managed Identity 사용
# Gen2에서 4개의 파일을 발견했습니다
```

### 보안 개선 효과

| 항목 | Before | After |
|------|--------|-------|
| Azure Files | Connection String | Connection String (제약) |
| Gen2 | Connection String | **Managed Identity** ✅ |
| 키 관리 | Secret 2개 필요 | Secret 1개만 필요 |
| 키 로테이션 | 수동 관리 | 자동 관리 (Gen2) |
| 감사 추적 | 제한적 | Azure AD 통합 (Gen2) |

### 참고 사항

1. **Azure Files MI 지원 현황**: Azure Files의 Managed Identity 지원은 현재 제한적이며, 특정 시나리오에서만 작동합니다.

2. **RBAC 전파 시간**: 역할 할당 후 최대 5분까지 전파 시간이 소요될 수 있습니다.

3. **Webhook 동작 조건**: Pod가 생성될 때 `azure.workload.identity/use: "true"` 레이블이 있어야 webhook이 환경변수를 주입합니다.

4. **Future Enhancement**: Azure Files가 Managed Identity를 완전 지원하게 되면, Connection String을 제거하고 전체를 MI로 전환 가능합니다.

---

**Last Updated**: 2025-10-14
**Status**: Resolved ✅
**Solution**: Hybrid Authentication (Files: Connection String, Gen2: Managed Identity)
