const { ShareServiceClient } = require('@azure/storage-file-share');
const { DataLakeServiceClient } = require('@azure/storage-file-datalake');
const { DefaultAzureCredential } = require('@azure/identity');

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
};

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
    console.log('Gen2: Managed Identity 사용');
    const credential = new DefaultAzureCredential();
    const accountUrl = `https://${config.gen2StorageAccount}.dfs.core.windows.net`;
    return new DataLakeServiceClient(accountUrl, credential);
  } else if (config.gen2ConnectionString) {
    console.log('Gen2: Connection String 사용');
    return DataLakeServiceClient.fromConnectionString(config.gen2ConnectionString);
  } else {
    throw new Error('Gen2 인증 설정이 필요합니다.');
  }
}

/**
 * Azure Files에서 파일 목록 가져오기
 */
async function getFilesFromAzureFiles() {
  console.log('Azure Files에서 파일 목록을 가져오는 중...');

  const serviceClient = createFilesClient();
  const shareClient = serviceClient.getShareClient(config.filesShareName);
  const directoryClient = shareClient.getDirectoryClient(config.filesDirectory);

  const files = [];

  try {
    for await (const item of directoryClient.listFilesAndDirectories()) {
      if (item.kind === 'file') {
        files.push(item.name);
      }
    }

    console.log(`Azure Files에서 ${files.length}개의 파일을 발견했습니다:`, files);
    return files;
  } catch (error) {
    console.error('Azure Files에서 파일 목록을 가져오는 중 오류 발생:', error.message);
    throw error;
  }
}

/**
 * Azure Data Lake Gen2에서 파일 목록 가져오기
 */
async function getFilesFromGen2() {
  console.log('Azure Data Lake Gen2에서 파일 목록을 가져오는 중...');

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

    console.log(`Gen2에서 ${files.length}개의 파일을 발견했습니다:`, files);
    return files;
  } catch (error) {
    if (error.statusCode === 404) {
      console.log('Gen2 경로가 존재하지 않습니다. 새로 생성됩니다.');
      return [];
    }
    console.error('Gen2에서 파일 목록을 가져오는 중 오류 발생:', error.message);
    throw error;
  }
}

/**
 * Azure Files에서 파일 다운로드
 */
async function downloadFileFromAzureFiles(fileName) {
  console.log(`Azure Files에서 파일 다운로드 중: ${fileName}`);

  const serviceClient = createFilesClient();
  const shareClient = serviceClient.getShareClient(config.filesShareName);
  const directoryClient = shareClient.getDirectoryClient(config.filesDirectory);
  const fileClient = directoryClient.getFileClient(fileName);

  try {
    const downloadResponse = await fileClient.download();
    const downloadedContent = await streamToBuffer(downloadResponse.readableStreamBody);
    console.log(`파일 다운로드 완료: ${fileName} (${downloadedContent.length} bytes)`);
    return downloadedContent;
  } catch (error) {
    console.error(`파일 다운로드 중 오류 발생: ${fileName}`, error.message);
    throw error;
  }
}

/**
 * Azure Data Lake Gen2에 파일 업로드
 */
async function uploadFileToGen2(fileName, content) {
  console.log(`Gen2에 파일 업로드 중: ${fileName}`);

  const serviceClient = createGen2Client();
  const fileSystemClient = serviceClient.getFileSystemClient(config.gen2FileSystem);

  // 파일 시스템이 없으면 생성
  try {
    await fileSystemClient.createIfNotExists();
  } catch (error) {
    console.log('파일 시스템 생성 확인 중:', error.message);
  }

  const targetFilePath = `${config.gen2TargetPath}/${fileName}`;
  const fileClient = fileSystemClient.getFileClient(targetFilePath);

  try {
    await fileClient.create();
    await fileClient.append(content, 0, content.length);
    await fileClient.flush(content.length);
    console.log(`파일 업로드 완료: ${targetFilePath}`);
  } catch (error) {
    console.error(`파일 업로드 중 오류 발생: ${fileName}`, error.message);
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
 * 메인 동기화 로직
 */
async function syncLogs() {
  console.log('=== 로그 동기화 작업 시작 ===');
  console.log('설정:', {
    filesAccount: config.filesStorageAccount,
    filesShare: config.filesShareName,
    filesDirectory: config.filesDirectory || '(root)',
    filesAuth: 'Connection String',
    gen2Account: config.gen2StorageAccount,
    gen2FileSystem: config.gen2FileSystem,
    gen2TargetPath: config.gen2TargetPath,
    gen2Auth: config.gen2UseManagedIdentity ? 'Managed Identity' : 'Connection String',
  });

  try {
    // 1. 양쪽에서 파일 목록 가져오기
    const [filesInAzureFiles, filesInGen2] = await Promise.all([
      getFilesFromAzureFiles(),
      getFilesFromGen2(),
    ]);

    // 2. Gen2에 없는 파일 찾기
    const filesToSync = filesInAzureFiles.filter(file => !filesInGen2.includes(file));

    if (filesToSync.length === 0) {
      console.log('동기화할 새로운 파일이 없습니다.');
      return;
    }

    console.log(`${filesToSync.length}개의 파일을 동기화합니다:`, filesToSync);

    // 3. 각 파일을 다운로드하고 업로드
    let successCount = 0;
    let failCount = 0;

    for (const fileName of filesToSync) {
      try {
        console.log(`\n[${successCount + failCount + 1}/${filesToSync.length}] 처리 중: ${fileName}`);

        const content = await downloadFileFromAzureFiles(fileName);
        await uploadFileToGen2(fileName, content);

        successCount++;
        console.log(`✓ ${fileName} 동기화 성공`);
      } catch (error) {
        failCount++;
        console.error(`✗ ${fileName} 동기화 실패:`, error.message);
      }
    }

    console.log('\n=== 동기화 작업 완료 ===');
    console.log(`성공: ${successCount}개, 실패: ${failCount}개`);

    if (failCount > 0) {
      process.exit(1);
    }
  } catch (error) {
    console.error('동기화 작업 중 치명적인 오류 발생:', error);
    process.exit(1);
  }
}

// 실행
syncLogs().catch((error) => {
  console.error('예상치 못한 오류:', error);
  process.exit(1);
});
