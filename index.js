// .env 파일 로드 (로컬 실행 시)
require('dotenv').config();

const { ShareServiceClient } = require('@azure/storage-file-share');
const { DataLakeServiceClient } = require('@azure/storage-file-datalake');
const { DefaultAzureCredential } = require('@azure/identity');
const pLimit = require('p-limit');

// 환경 변수에서 설정 값 가져오기
const config = {
  // Azure Files 설정
  filesStorageAccount: process.env.AZURE_FILES_ACCOUNT_NAME,
  filesShareName: process.env.AZURE_FILES_SHARE_NAME,
  filesDirectory: process.env.AZURE_FILES_DIRECTORY || '', // 빈 문자열은 루트 디렉토리

  // Azure Data Lake Gen2 설정
  gen2StorageAccount: process.env.AZURE_GEN2_ACCOUNT_NAME,
  gen2FileSystem: process.env.AZURE_GEN2_FILESYSTEM_NAME,
  gen2TargetPath: process.env.AZURE_GEN2_TARGET_PATH || 'logs',

  // Azure Files는 항상 Connection String 사용 (MI 지원 제한)
  filesConnectionString: process.env.AZURE_FILES_CONNECTION_STRING,

  // Gen2는 Managed Identity 우선 사용
  gen2UseManagedIdentity: process.env.GEN2_USE_MANAGED_IDENTITY !== 'false',
  gen2ConnectionString: process.env.AZURE_GEN2_CONNECTION_STRING,

  // 엔터프라이즈 설정
  concurrency: parseInt(process.env.CONCURRENCY || '5', 10), // 동시 처리 파일 수
  maxRetries: parseInt(process.env.MAX_RETRIES || '3', 10), // 최대 재시도 횟수
  initialRetryDelay: parseInt(process.env.INITIAL_RETRY_DELAY || '1000', 10), // 초기 재시도 지연 (ms)
  chunkSize: parseInt(process.env.CHUNK_SIZE || '4', 10) * 1024 * 1024, // 청크 크기 (MB -> bytes)
  circuitBreakerThreshold: parseInt(process.env.CIRCUIT_BREAKER_THRESHOLD || '10', 10), // 연속 실패 임계값
};

// 통계 추적
const stats = {
  totalFiles: 0,
  successCount: 0,
  failCount: 0,
  totalBytes: 0,
  consecutiveFailures: 0,
  startTime: null,
  failures: [], // 실패한 파일 추적
};

/**
 * 구조화된 로그 출력 (JSON)
 */
function log(level, message, metadata = {}) {
  const logEntry = {
    timestamp: new Date().toISOString(),
    level,
    message,
    ...metadata,
  };
  console.log(JSON.stringify(logEntry));
}

/**
 * 지수 백오프를 사용한 재시도 로직
 */
async function retryWithBackoff(fn, itemName, retries = config.maxRetries) {
  let lastError;

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const result = await fn();

      // 성공 시 연속 실패 카운터 리셋
      if (stats.consecutiveFailures > 0) {
        log('info', 'Consecutive failures reset after success', {
          previousFailures: stats.consecutiveFailures
        });
        stats.consecutiveFailures = 0;
      }

      return result;
    } catch (error) {
      lastError = error;

      if (attempt < retries) {
        const delay = config.initialRetryDelay * Math.pow(2, attempt);
        log('warn', 'Retry attempt after failure', {
          item: itemName,
          attempt: attempt + 1,
          maxRetries: retries,
          delayMs: delay,
          error: error.message,
        });
        await sleep(delay);
      }
    }
  }

  // 모든 재시도 실패
  stats.consecutiveFailures++;
  log('error', 'All retry attempts failed', {
    item: itemName,
    attempts: retries + 1,
    consecutiveFailures: stats.consecutiveFailures,
    error: lastError.message,
  });

  throw lastError;
}

/**
 * Circuit Breaker 체크
 */
function checkCircuitBreaker() {
  if (stats.consecutiveFailures >= config.circuitBreakerThreshold) {
    log('error', 'Circuit breaker triggered - too many consecutive failures', {
      consecutiveFailures: stats.consecutiveFailures,
      threshold: config.circuitBreakerThreshold,
    });
    throw new Error(`Circuit breaker open: ${stats.consecutiveFailures} consecutive failures exceeded threshold ${config.circuitBreakerThreshold}`);
  }
}

/**
 * Sleep utility
 */
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Azure Files 클라이언트 생성 (항상 Connection String 사용)
 */
function createFilesClient() {
  if (!config.filesConnectionString) {
    throw new Error('AZURE_FILES_CONNECTION_STRING 환경 변수가 필요합니다.');
  }
  return ShareServiceClient.fromConnectionString(config.filesConnectionString);
}

/**
 * Azure Data Lake Gen2 클라이언트 생성 (Managed Identity 우선)
 */
function createGen2Client() {
  if (config.gen2UseManagedIdentity) {
    log('info', 'Gen2 using Managed Identity authentication');
    const credential = new DefaultAzureCredential();
    const accountUrl = `https://${config.gen2StorageAccount}.dfs.core.windows.net`;
    return new DataLakeServiceClient(accountUrl, credential);
  } else if (config.gen2ConnectionString) {
    log('info', 'Gen2 using Connection String authentication');
    return DataLakeServiceClient.fromConnectionString(config.gen2ConnectionString);
  } else {
    throw new Error('Gen2 인증 설정이 필요합니다.');
  }
}

/**
 * Azure Files에서 파일 목록 가져오기
 */
async function getFilesFromAzureFiles() {
  log('info', 'Listing files from Azure Files');

  const serviceClient = createFilesClient();
  const shareClient = serviceClient.getShareClient(config.filesShareName);
  const directoryClient = shareClient.getDirectoryClient(config.filesDirectory);

  const files = [];

  try {
    for await (const item of directoryClient.listFilesAndDirectories()) {
      if (item.kind === 'file') {
        files.push({
          name: item.name,
          size: item.properties?.contentLength || 0,
        });
      }
    }

    log('info', 'Files listed from Azure Files', {
      count: files.length,
      totalSize: files.reduce((sum, f) => sum + f.size, 0),
    });
    return files;
  } catch (error) {
    log('error', 'Failed to list files from Azure Files', { error: error.message });
    throw error;
  }
}

/**
 * Azure Data Lake Gen2에서 파일 목록 가져오기
 */
async function getFilesFromGen2() {
  log('info', 'Listing files from Azure Data Lake Gen2');

  const serviceClient = createGen2Client();
  const fileSystemClient = serviceClient.getFileSystemClient(config.gen2FileSystem);

  const files = [];

  try {
    for await (const path of fileSystemClient.listPaths({ path: config.gen2TargetPath })) {
      if (!path.isDirectory) {
        // 전체 경로에서 파일 이름만 추출
        const fileName = path.name.split('/').pop();
        files.push(fileName);
      }
    }

    log('info', 'Files listed from Gen2', { count: files.length });
    return files;
  } catch (error) {
    if (error.statusCode === 404) {
      log('info', 'Gen2 path does not exist, will be created on first upload');
      return [];
    }
    log('error', 'Failed to list files from Gen2', { error: error.message });
    throw error;
  }
}

/**
 * Azure Files에서 Gen2로 파일 스트리밍 복사 (메모리 효율적)
 */
async function streamFileFromFilesToGen2(fileInfo) {
  const { name: fileName, size: fileSize } = fileInfo;

  log('info', 'Starting file sync', { fileName, fileSize });

  const filesServiceClient = createFilesClient();
  const filesShareClient = filesServiceClient.getShareClient(config.filesShareName);
  const filesDirectoryClient = filesShareClient.getDirectoryClient(config.filesDirectory);
  const fileClient = filesDirectoryClient.getFileClient(fileName);

  const gen2ServiceClient = createGen2Client();
  const fileSystemClient = gen2ServiceClient.getFileSystemClient(config.gen2FileSystem);

  // 파일 시스템이 없으면 생성
  await fileSystemClient.createIfNotExists();

  const targetFilePath = `${config.gen2TargetPath}/${fileName}`;
  const gen2FileClient = fileSystemClient.getFileClient(targetFilePath);

  try {
    // Gen2 파일 생성
    await gen2FileClient.create();

    // 스트리밍 다운로드 및 업로드 (청크 단위)
    let offset = 0;
    let uploadedBytes = 0;
    const chunkSize = config.chunkSize;

    while (offset < fileSize) {
      const count = Math.min(chunkSize, fileSize - offset);

      // 청크 다운로드
      const downloadResponse = await fileClient.download(offset, count);
      const chunkBuffer = await streamToBuffer(downloadResponse.readableStreamBody);

      // 청크 업로드
      await gen2FileClient.append(chunkBuffer, offset, chunkBuffer.length);

      offset += chunkBuffer.length;
      uploadedBytes += chunkBuffer.length;

      // 진행률 로그 (10% 단위로만 출력)
      const progress = Math.floor((uploadedBytes / fileSize) * 100);
      if (progress % 10 === 0 && uploadedBytes < fileSize) {
        log('info', 'File sync progress', {
          fileName,
          progress: `${progress}%`,
          uploadedBytes,
          totalBytes: fileSize,
        });
      }
    }

    // 업로드 완료
    await gen2FileClient.flush(fileSize);

    log('info', 'File sync completed', {
      fileName,
      size: fileSize,
      targetPath: targetFilePath,
    });

    return { fileName, size: fileSize };
  } catch (error) {
    log('error', 'File sync failed', {
      fileName,
      error: error.message,
      stack: error.stack,
    });
    throw error;
  }
}

/**
 * Stream을 Buffer로 변환
 */
async function streamToBuffer(readableStream) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    readableStream.on('data', (data) => {
      chunks.push(data instanceof Buffer ? data : Buffer.from(data));
    });
    readableStream.on('end', () => {
      resolve(Buffer.concat(chunks));
    });
    readableStream.on('error', reject);
  });
}

/**
 * 메인 동기화 로직 (엔터프라이즈급)
 */
async function syncLogs() {
  stats.startTime = Date.now();

  log('info', 'Sync job started', {
    config: {
      filesAccount: config.filesStorageAccount,
      filesShare: config.filesShareName,
      filesDirectory: config.filesDirectory || '(root)',
      filesAuth: 'Connection String',
      gen2Account: config.gen2StorageAccount,
      gen2FileSystem: config.gen2FileSystem,
      gen2TargetPath: config.gen2TargetPath,
      gen2Auth: config.gen2UseManagedIdentity ? 'Managed Identity' : 'Connection String',
      concurrency: config.concurrency,
      maxRetries: config.maxRetries,
      chunkSize: `${config.chunkSize / 1024 / 1024}MB`,
      circuitBreakerThreshold: config.circuitBreakerThreshold,
    },
  });

  try {
    // 1. 양쪽에서 파일 목록 가져오기
    const [filesInAzureFiles, filesInGen2] = await Promise.all([
      retryWithBackoff(() => getFilesFromAzureFiles(), 'list-azure-files'),
      retryWithBackoff(() => getFilesFromGen2(), 'list-gen2'),
    ]);

    // 2. Gen2에 없는 파일 찾기
    const gen2FileNames = new Set(filesInGen2);
    const filesToSync = filesInAzureFiles.filter(file => !gen2FileNames.has(file.name));

    stats.totalFiles = filesToSync.length;

    if (filesToSync.length === 0) {
      log('info', 'No new files to sync');
      printFinalStats();
      return;
    }

    log('info', 'Files to sync', {
      count: filesToSync.length,
      totalSize: filesToSync.reduce((sum, f) => sum + f.size, 0),
    });

    // 3. 병렬 처리로 파일 동기화 (동시성 제한)
    const limit = pLimit(config.concurrency);
    const syncTasks = filesToSync.map((fileInfo, index) =>
      limit(async () => {
        // Circuit Breaker 체크
        checkCircuitBreaker();

        log('info', 'Processing file', {
          fileName: fileInfo.name,
          progress: `${index + 1}/${filesToSync.length}`,
          size: fileInfo.size,
        });

        try {
          // 재시도 로직 적용
          const result = await retryWithBackoff(
            () => streamFileFromFilesToGen2(fileInfo),
            fileInfo.name
          );

          stats.successCount++;
          stats.totalBytes += result.size;

          return { success: true, fileName: fileInfo.name, size: result.size };
        } catch (error) {
          stats.failCount++;
          stats.failures.push({
            fileName: fileInfo.name,
            error: error.message,
            timestamp: new Date().toISOString(),
          });

          return { success: false, fileName: fileInfo.name, error: error.message };
        }
      })
    );

    // 모든 동기화 작업 대기
    const results = await Promise.all(syncTasks);

    // 최종 통계 출력
    printFinalStats();

    // 실패가 있으면 종료 코드 1
    if (stats.failCount > 0) {
      log('error', 'Sync job completed with failures', {
        failures: stats.failures,
      });
      process.exit(1);
    }

    log('info', 'Sync job completed successfully');

  } catch (error) {
    log('error', 'Sync job failed', {
      error: error.message,
      stack: error.stack,
    });
    printFinalStats();
    process.exit(1);
  }
}

/**
 * 최종 통계 출력
 */
function printFinalStats() {
  const duration = stats.startTime ? (Date.now() - stats.startTime) / 1000 : 0;

  log('info', 'Sync job statistics', {
    totalFiles: stats.totalFiles,
    successCount: stats.successCount,
    failCount: stats.failCount,
    totalBytes: stats.totalBytes,
    totalMB: (stats.totalBytes / 1024 / 1024).toFixed(2),
    durationSeconds: duration.toFixed(2),
    throughputMBps: stats.totalBytes > 0 ? ((stats.totalBytes / 1024 / 1024) / duration).toFixed(2) : '0',
    failures: stats.failures.length > 0 ? stats.failures : undefined,
  });
}

// 실행
syncLogs().catch((error) => {
  log('error', 'Unexpected error', {
    error: error.message,
    stack: error.stack,
  });
  process.exit(1);
});
