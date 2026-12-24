/**
 * 上流と同じ引数で動かして結果を比べる一覧。
 * 期待値は `test/record/cli.ts` が上流の Python から記録する。開発用のテストで、置き換えの証拠にはならない。
 */
export interface Reply {
  status?: number;
  headers?: Record<string, string>;
  body?: unknown;
}
export interface Case {
  args: string[];
  replies?: Reply[];
  env?: Record<string, string>;
}
const c = (line: string | string[], replies?: Reply[], env?: Record<string, string>): Case => ({
  args: Array.isArray(line) ? line : line.split(' ').filter(Boolean),
  replies,
  env,
});
const T = { body: { TableNames: ['a', 'b', '日本語'], LastEvaluatedTableName: 'n1' } };
const T2 = { body: { TableNames: ['c', 'd'] } };
const ERR = {
  status: 400,
  body: {
    __type: 'com.amazonaws.dynamodb.v20120810#ResourceNotFoundException',
    message: 'Requested resource not found',
  },
};
const DESC = {
  body: {
    Table: {
      TableName: 't',
      CreationDateTime: 1700000000.123,
      ItemCount: 5,
      KeySchema: [{ AttributeName: 'id', KeyType: 'HASH' }],
      ProvisionedThroughput: { ReadCapacityUnits: 1, WriteCapacityUnits: 2 },
      Unknown: 1,
    },
  },
};
const SCAN = [
  {
    body: {
      Items: [{ id: { S: '1' }, b: { B: 'AAEC' } }],
      Count: 1,
      ScannedCount: 2,
      LastEvaluatedKey: { id: { B: 'AAEC' } },
    },
  },
  {
    body: {
      Items: [{ id: { S: '2' }, n: { N: '1.0' }, l: { L: [{ BOOL: true }, { NULL: true }] } }],
      Count: 1,
      ScannedCount: 3,
    },
  },
];
const LOGS = [
  {
    body: {
      events: [{ timestamp: 1, message: 'a\tb', ingestionTime: 2 }],
      nextForwardToken: 'f1',
      nextBackwardToken: 'b1',
    },
  },
  { body: { events: [], nextForwardToken: 'f1', nextBackwardToken: 'b1' } },
];
export const CASES: Case[] = [
  // 出力とページング
  c('dynamodb list-tables', [T, T2]),
  c('dynamodb list-tables --output text', [T, T2]),
  c('dynamodb list-tables --output table', [T, T2]),
  c('dynamodb list-tables --output table --color on', [T, T2]),
  c('dynamodb describe-table --table-name t --output table --color on', [DESC]),
  c('dynamodb list-tables --output yaml', [T, T2]),
  c('dynamodb list-tables --output yaml-stream', [T, T2]),
  c('dynamodb list-tables --output off', [T, T2]),
  c('dynamodb list-tables --output xml', [T, T2]),
  c('dynamodb list-tables --max-items 2', [T, T2]),
  c('dynamodb list-tables --max-items 2 --output text', [T, T2]),
  c('dynamodb list-tables --max-items 3 --page-size 3', [T, T2]),
  c('dynamodb list-tables --max-items 0', [T, T2]),
  c('dynamodb list-tables --max-items x', [T, T2]),
  c(
    [
      'dynamodb',
      'list-tables',
      '--starting-token',
      Buffer.from('{"ExclusiveStartTableName": null, "boto_truncate_amount": 2}').toString('base64'),
    ],
    [T, T2],
  ),
  c('dynamodb list-tables --starting-token abc', [T2]),
  c('dynamodb list-tables --starting-token a___b___c', [T2]),
  c('dynamodb list-tables --no-paginate', [T, T2]),
  c('dynamodb list-tables --no-paginate --max-items 3', [T, T2]),
  c('dynamodb list-tables --limit 5', [T, T2]),
  c('dynamodb list-tables --limit 5 --max-items 3', [T, T2]),
  c('dynamodb list-tables --exclusive-start-table-name q', [T, T2]),
  c('dynamodb list-tables --query TableNames[0]', [T, T2]),
  c('dynamodb list-tables --query TableNames[0] --output text', [T, T2]),
  c('dynamodb list-tables --query length(TableNames) --output yaml', [T, T2]),
  c('dynamodb list-tables --query nope', [T, T2]),
  c('dynamodb list-tables --query [[', [T, T2]),
  c('dynamodb list-tables --query foo(', [T, T2]),
  c('dynamodb list-tables', [T, T]),
  c('dynamodb scan --table-name t', SCAN),
  c('dynamodb scan --table-name t --max-items 1', SCAN),
  c('dynamodb scan --table-name t --page-size 1 --output text', SCAN),
  c('dynamodb scan --table-name t --output table', SCAN),
  c('dynamodb scan --table-name t --no-paginate', SCAN),
  c('dynamodb describe-table --table-name t', [DESC]),
  c('dynamodb describe-table --table-name t --output text', [DESC]),
  c('dynamodb describe-table --table-name t --profile wire', [DESC]),
  c('dynamodb describe-table --table-name t --profile text', [DESC]),
  c('dynamodb describe-table --table-name t --profile badts', [DESC]),
  c('dynamodb describe-table --table-name t --profile missing', [DESC]),
  c('dynamodb describe-table --table-name t', [DESC], { AWS_PROFILE: 'missing' }),
  c('logs get-log-events --log-group-name g --log-stream-name s', LOGS),
  c('logs describe-log-groups --max-items 1', [
    { body: { logGroups: [{ logGroupName: 'a', creationTime: 1 }, { logGroupName: 'b' }], nextToken: 'x' } },
  ]),
  c('ecs list-clusters --max-items 1', [{ body: { clusterArns: ['a', 'b'], nextToken: 'x' } }]),
  c('ssm describe-parameters --page-size 2', [{ body: { Parameters: [{ Name: 'a', LastModifiedDate: 1.5e9 }] } }]),
  // 誤り
  c('dynamodb describe-table --table-name t', [ERR]),
  c('dynamodb describe-table --table-name t --cli-error-format json', [ERR]),
  c('dynamodb describe-table --table-name t --cli-error-format yaml', [ERR]),
  c('dynamodb describe-table --table-name t --cli-error-format text', [ERR]),
  c('dynamodb describe-table --table-name t --cli-error-format table', [ERR]),
  c('dynamodb describe-table --table-name t --cli-error-format legacy', [ERR]),
  c('dynamodb describe-table --table-name t', [ERR], { AWS_CLI_ERROR_FORMAT: 'bogus' }),
  c('dynamodb transact-write-items --transact-items []', [
    {
      status: 400,
      body: {
        __type: 'x#TransactionCanceledException',
        Message: 'no',
        CancellationReasons: [{ Code: 'None' }, { Code: 'X', Message: 'm' }],
      },
    },
  ]),
  c('dynamodb describe-table --table-name t', [
    { status: 400, headers: { 'x-amzn-errortype': 'FooException:http://x' }, body: { message: 'hi', Extra: 1 } },
  ]),
  c('dynamodb describe-table --table-name t', [{ status: 500, body: '' }]),
  c('dynamodb describe-table --table-name t', [{ status: 503, body: '<html>x' }, DESC]),
  c('dynamodb describe-table --table-name t', [
    { status: 400, body: { __type: 'ThrottlingException', message: 'slow' } },
    DESC,
  ]),
  c('dynamodb describe-table --table-name t', [{ status: 400, body: 'not json' }]),
  c('dynamodb describe-table --table-name t', [{ status: 404, body: {} }]),
  c('dynamodb describe-table --table-name t', [{ body: 'not json' }]),
  c('kms describe-key --key-id k', [{ status: 400, body: { __type: 'NotFoundException', message: 'nf' } }]),
  c('dynamodb describe-table --table-name t', [], { AWS_ENDPOINT_URL: 'http://127.0.0.1:1', AWS_MAX_ATTEMPTS: '1' }),
  c('dynamodb describe-table', []),
  c('dynamodb describe-table --table-name', []),
  c('dynamodb describe-table --table-name t extra', []),
  c('dynamodb describe-table --table-name t --tabel-name x --regoin y', []),
  c('dynamodb describe-table --table t', [DESC]),
  c('dynamodb describe-table --table-name=t', [DESC]),
  c('dynamodb describe-tables', []),
  c('dynamodb zzz', []),
  c('dynamodb', []),
  c('dynamo list-tables', []),
  c('zzzzzz', []),
  c([], []),
  c('--foo dynamodb list-tables', [T2]),
  c('--region us-east-1 dynamodb list-tables', [T2]),
  c('dynamodb --region us-east-1 list-tables', [T2]),
  c('dynamodb list-tables --region', [T2]),
  c('dynamodb list-tables --region us_east!', [T2]),
  c('dynamodb list-tables --no-c', [T2]),
  c('dynamodb list-tables --endpoint-url localhost', [T2]),
  c('dynamodb list-tables --endpoint-url localhost:80', [T2]),
  c('dynamodb list-tables --cli-read-timeout x', [T2]),
  c('dynamodb list-tables --cli-read-timeout 0', [T2]),
  c('dynamodb list-tables --cli-auto-prompt --no-cli-auto-prompt', [T2]),
  c('dynamodb list-tables --no-sign-request', [T2]),
  c('dynamodb list-tables --no-sign-request', [T2], { AWS_ACCESS_KEY_ID: '', AWS_SECRET_ACCESS_KEY: '' }),
  c('dynamodb list-tables', [T2], { AWS_ACCESS_KEY_ID: '', AWS_SECRET_ACCESS_KEY: '' }),
  c('dynamodb list-tables', [T2], { AWS_SECRET_ACCESS_KEY: '' }),
  c('dynamodb list-tables', [T2], { AWS_SESSION_TOKEN: 'tok', AWS_ACCOUNT_ID: '123456789012' }),
  c('dynamodb list-tables', [T2], { AWS_REGION: 'ap-northeast-1' }),
  c('dynamodb list-tables', [T2], { AWS_CONFIG_FILE: '/nonexistent' }),
  c('dynamodb list-tables', [T2], { AWS_CONFIG_FILE: '/nonexistent', AWS_ENDPOINT_URL: '' }),
  c('dynamodb list-tables', [T2], { AWS_USE_FIPS_ENDPOINT: 'true' }),
  // 引数の値
  c(
    ['dynamodb', 'get-item', '--table-name', 't', '--key', '{"id":{"S":"1"}}'],
    [{ body: { Item: { id: { S: '1' } } } }],
  ),
  c(['dynamodb', 'get-item', '--table-name', 't', '--key', 'id={S=1}'], [{ body: {} }]),
  c(['dynamodb', 'get-item', '--table-name', 't', '--key', 'file://v.json'], [{ body: {} }]),
  c(['dynamodb', 'get-item', '--table-name', 't', '--key', 'file://nope.json'], [{ body: {} }]),
  c(['dynamodb', 'get-item', '--table-name', 't', '--key', 'file://bin.dat'], [{ body: {} }]),
  c(['dynamodb', 'get-item', '--table-name', 't', '--key', 'fileb://v.json'], [{ body: {} }]),
  c(['dynamodb', 'get-item', '--table-name', 't', '--key', '{"id":'], [{ body: {} }]),
  c(['dynamodb', 'get-item', '--table-name', 't', '--key', '{"id":{"X":1}}'], [{ body: {} }]),
  c(['dynamodb', 'get-item', '--table-name', 't', '--key', 'id'], [{ body: {} }]),
  c(['dynamodb', 'get-item', '--table-name', 't', '--key', 'id={S=1'], [{ body: {} }]),
  c(['dynamodb', 'get-item', '--table-name', 't', '--key', 'id={S=日本😀},x=['], [{ body: {} }]),
  c(['dynamodb', 'get-item', '--table-name', 't', '--key', ''], [{ body: {} }]),
  c(
    [
      'dynamodb',
      'get-item',
      '--table-name',
      't',
      '--key',
      '{"id":{"S":"1"}}',
      '--consistent-read',
      '--no-consistent-read',
    ],
    [{ body: {} }],
  ),
  c(
    [
      'dynamodb',
      'put-item',
      '--table-name',
      't',
      '--item',
      '{"b":{"B":"AAEC"},"n":{"N":"1"},"s":{"SS":["a"]},"m":{"M":{"x":{"BOOL":false}}}}',
    ],
    [{ body: {} }],
  ),
  c(['dynamodb', 'put-item', '--table-name', 't', '--item', '{"b":{"B":"A"}}'], [{ body: {} }]),
  c(
    [
      'dynamodb',
      'put-item',
      '--table-name',
      't',
      '--item',
      '{"b":{"B":"raw!"}}',
      '--cli-binary-format',
      'raw-in-base64-out',
    ],
    [{ body: {} }],
  ),
  c(
    [
      'dynamodb',
      'create-table',
      '--table-name',
      't',
      '--attribute-definitions',
      'AttributeName=id,AttributeType=S',
      'AttributeName=x,AttributeType=N',
      '--key-schema',
      'AttributeName=id,KeyType=HASH',
      '--provisioned-throughput',
      'ReadCapacityUnits=5,WriteCapacityUnits=5',
      '--tags',
      'Key=a,Value=b c',
      'Key=d,Value=',
    ],
    [DESC],
  ),
  c(
    [
      'dynamodb',
      'create-table',
      '--table-name',
      't',
      '--provisioned-throughput',
      'ReadCapacityUnits=x,WriteCapacityUnits=5',
    ],
    [DESC],
  ),
  c(
    [
      'dynamodb',
      'create-table',
      '--table-name',
      't',
      '--global-secondary-indexes',
      'IndexName=a,KeySchema=[{AttributeName=x,KeyType=HASH}],Projection={ProjectionType=INCLUDE,NonKeyAttributes=q}',
      '--deletion-protection-enabled',
    ],
    [DESC],
  ),
  c(['dynamodb', 'create-table', '--table-name', 't', '--tags', 'Key=a,Key=b'], [DESC]),
  c(['dynamodb', 'batch-get-item', '--request-items', 'file://v.json'], [DESC]),
  c(
    ['kms', 'encrypt', '--key-id', 'k', '--plaintext', 'fileb://bin.dat'],
    [{ body: { CiphertextBlob: 'AAEC', KeyId: 'k' } }],
  ),
  c(
    ['kms', 'encrypt', '--key-id', 'k', '--plaintext', 'aGVsbG8=', '--encryption-context', 'a=b,c=d'],
    [{ body: { CiphertextBlob: 'AAEC', KeyId: 'k' } }],
  ),
  c(['kms', 'encrypt', '--key-id', 'k', '--plaintext', 'aGVsbG8'], [{ body: {} }]),
  c(
    ['kms', 'decrypt', '--ciphertext-blob', 'fileb://bin.dat', '--output', 'text', '--query', 'Plaintext'],
    [{ body: { Plaintext: 'AAEC' } }],
  ),
  c(['firehose', 'put-record-batch', '--delivery-stream-name', 's', '--records', 'aGk=', 'aG8='], [{ body: {} }]),
  c(['workspaces', 'reboot-workspaces', '--reboot-workspace-requests', 'ws-1', 'WorkspaceId=ws-2'], [{ body: {} }]),
  c(['workspaces', 'terminate-workspaces', '--terminate-workspace-requests', 'ws-1'], [{ body: {} }]),
  c(
    ['ecs', 'describe-tasks', '--tasks', 'a', 'b', '--cluster', 'c'],
    [{ body: { tasks: [{ createdAt: 1700000000, cpu: '1' }], failures: [] } }],
  ),
  c(['ecs', 'describe-tasks', '--tasks', '["a","b"]'], [{ body: {} }]),
  c(['ecs', 'describe-tasks', '--tasks'], [{ body: {} }]),
  c(['ecs', 'describe-tasks', '--tasks', 'file://list.txt'], [{ body: {} }]),
  c(
    [
      'ecs',
      'run-task',
      '--task-definition',
      't',
      '--network-configuration',
      'awsvpcConfiguration={subnets=[a,b],securityGroups=[c],assignPublicIp=ENABLED}',
      '--count',
      '2',
      '--client-token',
      'tok',
    ],
    [{ body: {} }],
  ),
  c(['ecs', 'run-task', '--task-definition', 't', '--count', 'x'], [{ body: {} }]),
  c(
    ['ecs', 'update-service', '--service', 's', '--force-new-deployment', '--desired-count', '0'],
    [{ body: { service: { serviceName: 's', desiredCount: 0 } } }],
  ),
  c(
    [
      'events',
      'put-events',
      '--entries',
      '[{"Source":"a","DetailType":"b","Detail":"{}","Time":"2020-01-01T00:00:00Z"}]',
    ],
    [{ body: { FailedEntryCount: 0, Entries: [] } }],
  ),
  c(['events', 'put-events', '--entries', 'Source=a,Time=1577836800'], [{ body: {} }]),
  c(['events', 'put-events', '--entries', 'Source=a,Time=nope'], [{ body: {} }]),
  c(
    ['cloudtrail', 'lookup-events', '--start-time', '2020-01-01', '--end-time', '1577836800'],
    [{ body: { Events: [{ EventTime: 1.6e9 }] } }],
  ),
  c(['logs', 'filter-log-events', '--log-group-name', 'g', '--start-time', '1', '--limit', '-1'], [{ body: {} }]),
  c(['logs', 'filter-log-events', '--log-group-name', 'g', '--start-time', '1.5'], [{ body: {} }]),
  c(
    ['secretsmanager', 'create-secret', '--name', 'n', '--secret-string', '{"a":1}', '--client-request-token', 'x'],
    [{ body: { ARN: 'a', Name: 'n' } }],
  ),
  c(
    [
      'secretsmanager',
      'create-secret',
      '--name',
      'n',
      '--secret-binary',
      'fileb://bin.dat',
      '--client-request-token',
      'x',
    ],
    [{ body: {} }],
  ),
  c(
    ['ssm', 'put-parameter', '--name', '/a', '--value', 'file://list.txt', '--type', 'String', '--overwrite'],
    [{ body: { Version: 1 } }],
  ),
  c(
    ['ssm', 'get-parameters', '--names', 'a', '--with-decryption'],
    [{ body: { Parameters: [{ Name: 'a', LastModifiedDate: 1700000000.5 }], InvalidParameters: [] } }],
  ),
  c(
    ['cognito-idp', 'list-users', '--user-pool-id', 'p', '--attributes-to-get', 'a', '--max-items', '1'],
    [{ body: { Users: [{ Username: 'a' }, { Username: 'b' }] } }],
  ),
  c(
    ['stepfunctions', 'start-execution', '--state-machine-arn', 'arn', '--input', '{"a": 1}'],
    [{ body: { startDate: 1.7e9 } }],
  ),
  c(['stepfunctions', 'start-sync-execution', '--state-machine-arn', 'arn'], [{ body: { startDate: 1.7e9 } }]),
  c(
    ['glue', 'get-tables', '--database-name', 'd'],
    [{ body: { TableList: [{ Name: 'x', Parameters: { b: '1', a: '2' }, CreateTime: 1 }] } }],
  ),
  c(
    [
      'athena',
      'start-query-execution',
      '--query-string',
      'select 1',
      '--result-configuration',
      'OutputLocation=s3://b/',
      '--client-request-token',
      'x'.repeat(32),
    ],
    [{ body: { QueryExecutionId: 'q' } }],
  ),
  c(['configservice', 'describe-config-rules'], [{ body: { ConfigRules: [] } }]),
  c(['deploy', 'list-applications'], [{ body: { applications: ['a'] } }]),
  c(['emr', 'list-steps', '--cluster-id', 'j'], [{ body: { Steps: [] } }]),
  c(['emr', 'list-steps'], [{ body: { Steps: [] } }]),
  c(['emr', 'list-steps', '--profile', 'emr', '--region', 'us-east-1'], [{ body: { Steps: [] } }]),
  c(
    ['kinesis', 'put-record', '--stream-name', 's', '--data', 'aGk=', '--partition-key', 'k'],
    [{ body: { ShardId: 's', SequenceNumber: '1' } }],
  ),
  c(
    ['kinesis', 'describe-stream', '--stream-name', 's'],
    [{ body: { StreamDescription: { Shards: [{ ShardId: 'a' }], HasMoreShards: false, StreamName: 's' } } }],
  ),
  c(['organizations', 'list-accounts'], [{ body: { Accounts: [{ Id: '1', JoinedTimestamp: 1.5e9 }] } }]),
  c(
    [
      'sqs',
      'send-message',
      '--queue-url',
      'http://q/1/x',
      '--message-body',
      'b',
      '--message-attributes',
      'a={StringValue=1,DataType=String}',
    ],
    [{ body: { MessageId: 'm', MD5OfMessageBody: '92eb5ffee6ae2fec3ad71c777531578f' } }],
  ),
  c(
    ['codebuild', 'batch-get-builds', '--ids', 'a:b'],
    [{ body: { builds: [{ id: 'a:b', startTime: 1.7e9, buildComplete: true }], buildsNotFound: ['z'] } }],
  ),
  c(
    ['sagemaker', 'list-models', '--name-contains', 'x', '--output', 'text'],
    [{ body: { Models: [{ ModelName: 'a', ModelArn: 'b', CreationTime: 1.7e9 }] } }],
  ),
  c(['wafv2', 'list-web-acls', '--scope', 'REGIONAL'], [{ body: { WebACLs: [] } }]),
  c(
    ['resourcegroupstaggingapi', 'get-resources', '--tag-filters', 'Key=a,Values=b,c', 'Key=d'],
    [{ body: { ResourceTagMappingList: [] } }],
  ),
  c(
    ['resourcegroupstaggingapi', 'get-resources', '--tag-filters', 'Key=a,Values=b', '--page-size', '3'],
    [{ body: { PaginationToken: '', ResourceTagMappingList: [] } }],
  ),
  // 入力の取り込みと骨組み
  c(['dynamodb', 'describe-table', '--cli-input-json', '{"TableName":"t"}'], [DESC]),
  c(['dynamodb', 'describe-table', '--cli-input-json', '{"TableName":"t"}', '--table-name', 'win'], [DESC]),
  c(['dynamodb', 'describe-table', '--cli-input-json', '[1]'], [DESC]),
  c(['dynamodb', 'describe-table', '--cli-input-json', '{x'], [DESC]),
  c(['dynamodb', 'describe-table', '--cli-input-json', '{}'], [DESC]),
  c(['dynamodb', 'describe-table', '--cli-input-json', '{"Nope":1,"TableName":5}'], [DESC]),
  c(['dynamodb', 'describe-table', '--cli-input-yaml', 'TableName: t'], [DESC]),
  c(['dynamodb', 'describe-table', '--cli-input-yaml', 'TableName: [t'], [DESC]),
  c(['dynamodb', 'describe-table', '--cli-input-yaml', 'a', '--cli-input-json', '{}'], [DESC]),
  c(['dynamodb', 'list-tables', '--cli-input-json', '{"Limit":2}'], [T, T2]),
  c(['dynamodb', 'list-tables', '--cli-input-json', '{"PaginationConfig":{"MaxItems":2}}'], [T, T2]),
  c('dynamodb describe-table --generate-cli-skeleton', []),
  c('dynamodb create-table --generate-cli-skeleton input', []),
  c('ecs register-task-definition --generate-cli-skeleton', []),
  c('dynamodb describe-table --generate-cli-skeleton output', []),
  c('dynamodb describe-table --table-name t --generate-cli-skeleton output', []),
  c('dynamodb list-tables --generate-cli-skeleton output --output text', []),
  c('dynamodb describe-table --generate-cli-skeleton bogus', []),
  c('kms decrypt --ciphertext-blob AA== --generate-cli-skeleton output', []),
];

/** まだ合わないもの。合うようになったら、この一覧から消すまでテストが失敗する */
export const KNOWN_DIFFERENCES: Record<string, string> = {
  'ecs run-task': '上流が引数を足しているコマンド (model-modified) は未対応',
  'ecs update-service': '上流が引数を足しているコマンド (model-modified) は未対応',
  'athena start-query-execution': 'rest-json 方式は未対応',
  'dynamodb list-tables --output table --color on':
    'ページの取得中に失敗したとき、上流は標準エラー出力にも色を戻す制御文字を付ける',
};

export function knownDifference({ args }: Case): string | null {
  const line = args.join(' ');
  // 色の違いは、続きの場所の検査で失敗する 1 件だけに出る
  return (
    Object.entries(KNOWN_DIFFERENCES).find(([key]) =>
      key.includes('--color') ? line === key : line.startsWith(key),
    )?.[1] ?? null
  );
}
