import { Backend } from "../route";
import { Api } from "../db";

export type UploadBody = {
    name: string; // filename
    mt: string;   // mimeType
};

const rateLimit = 30;

const Method: Backend['method'] = 'post';
const Handler: Backend['handler'] = async (req, res) => {
    const file = req.files as Express.Multer.File[];

    const apiKey = req.headers['x-api-key'] as string | undefined;

    const buffer = file[0]?.buffer;
    const name = file[0]?.originalname;

    if (!file || !name) {
        return res.status(400).json({ success: false, message: 'file required' });
    }

    if (buffer.length > 1024 * 1024 * 3) {
        return res.status(400).json({ success: false, message: 'file size limited to 3MB' });
    }

    if (Api.rateLimit(apiKey, rateLimit)) {
        return res.status(400).json({ success: false, message: 'rate limited' });
    }

    const expiredAt = Api.getExpiredAt(apiKey);
    const uploadRes = await Api.createMedia(expiredAt, buffer, name);

    return res.json({
        success: true,
        ...uploadRes
    });
};

export default {
    method: Method,
    handler: Handler
} as Backend;