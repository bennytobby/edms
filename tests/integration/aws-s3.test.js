const { Readable } = require('node:stream');
const { S3Client, DeleteObjectCommand, GetObjectCommand } = require('@aws-sdk/client-s3');
const { Upload } = require('@aws-sdk/lib-storage');

describe('AWS S3 Integration Tests', () => {
    const params = { Bucket: 'test-bucket', Key: 'test file.txt' };
    const body = Buffer.from('test file content');
    let s3;
    let handle;

    beforeEach(() => {
        handle = jest.fn();
        s3 = new S3Client({
            region: 'aws-global',
            credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
            ignoreConfiguredEndpointUrls: true,
            requestHandler: { handle }
        });
    });

    it('resolves the legacy us-east-1 endpoint and signing region', async () => {
        handle.mockResolvedValue({ response: { statusCode: 204, headers: {} } });
        await s3.send(new DeleteObjectCommand(params));
        const [request] = handle.mock.calls[0];
        expect(request.hostname).toBe('test-bucket.s3.amazonaws.com');
        expect(request.headers.authorization).toContain('/us-east-1/s3/aws4_request');
    });

    it('uploads with the original content type and returns the legacy object URL', async () => {
        handle.mockResolvedValue({ response: { statusCode: 200, headers: { etag: '"test-etag"' } } });
        const result = await new Upload({
            client: s3,
            params: { ...params, Body: body, ContentType: 'text/plain' }
        }).done();
        expect(result.Location).toBe('https://test-bucket.s3.amazonaws.com/test%20file.txt');
        const [request] = handle.mock.calls[0];
        expect(request.method).toBe('PUT');
        expect(request.headers['content-type']).toBe('text/plain');
        expect(request.body).toEqual(body);
    });

    it('downloads an object as a stream and collects the original bytes', async () => {
        handle.mockResolvedValue({
            response: { statusCode: 200, headers: {}, body: Readable.from([body]) }
        });
        const result = await s3.send(new GetObjectCommand(params));
        expect(Buffer.from(await result.Body.transformToByteArray())).toEqual(body);
    });

    it('deletes the requested key', async () => {
        handle.mockResolvedValue({ response: { statusCode: 204, headers: {} } });
        await s3.send(new DeleteObjectCommand(params));
        const [request] = handle.mock.calls[0];
        expect(request.method).toBe('DELETE');
        expect(request.path).toBe('/test%20file.txt');
    });
});
