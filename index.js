import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { spawn } from 'node:child_process';
import { URL } from 'node:url';
import { chooseFormat, Quality, Ytdl, parseVideoId } from '@distube/ytdl-core';
import ffmpegPath from 'ffmpeg-static';

const ytdl = new Ytdl();
const mediaDirectory = path.resolve('media');
const processing = new Map();
fs.mkdirSync(mediaDirectory, { recursive: true });

let database = {
    save: () => {
        fs.writeFileSync(
            'database.json',
            JSON.stringify(
                database,
                (key, value) => {
                    if (key == 'save') return undefined;
                    else return value;
                },
                '    '
            ),
            'utf-8'
        )
    }
}
try {
    database = {
        ...database,
        ...JSON.parse(fs.readFileSync('database.json', 'utf-8'))
    };
} catch (err) {
    console.error(err)
    console.log('Cannot read database, asssume empty')
}

/**
 * Redirect the response to the loc
 * @param {http.ServerResponse} res Server respond
 * @param {String} loc Location to redirect
 */
function redirect(res, loc) {
    res.writeHead(302, {
        'Location': loc
    });
    res.end()
}

/**
 * Check if the URL is expired
 * @param {String} url URL to check
 * @returns {Boolean} True if the link is still valid
 */
function expireCheck(url) {
    if (typeof url === 'string' && url.startsWith('/media/'))
        return true;
    url = new URL(url)
    if (url.searchParams.get('expire') > new Date() / 1000)
        return true
    return false
}

async function downloadStream(info, options, destination) {
    await pipeline(
        ytdl.download(info, options),
        fs.createWriteStream(destination)
    );
}

function runFfmpeg(args) {
    return new Promise((resolve, reject) => {
        const ffmpeg = spawn(ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
        let stderr = '';

        ffmpeg.stderr.on('data', chunk => stderr += chunk);
        ffmpeg.on('error', reject);
        ffmpeg.on('close', code => {
            if (code === 0) resolve();
            else reject(new Error(`FFmpeg exited with code ${code}: ${stderr.slice(-2000)}`));
        });
    });
}

async function buildLocalMedia(id) {
    if (!ffmpegPath)
        throw new Error('FFmpeg binary is unavailable');

    const videoTemp = path.join(mediaDirectory, `${id}.video.tmp`);
    const audioTemp = path.join(mediaDirectory, `${id}.audio.tmp`);
    const videoOutput = path.join(mediaDirectory, `${id}.mp4`);
    const audioOutput = path.join(mediaDirectory, `${id}.m4a`);
    let completed = false;

    try {
        await Promise.all([
            fs.promises.rm(videoOutput, { force: true }),
            fs.promises.rm(audioOutput, { force: true })
        ]);
        const info = await ytdl.getInfo(`https://youtube.com/watch?v=${id}`);
        const videoFilter = { hasAudio: false, hasVideo: true };
        let videoOptions = { quality: Quality.HighestVideo, filter: videoFilter };

        // If the video is longer than 10 minutes, use a lower quality
        if (info.videoDetails.lengthSeconds > 10 * 60) {
            const mediumFormats = info.formats.filter(format =>
                format.hasVideo && !format.hasAudio && format.height <= 720
            );
            const availableFormats = mediumFormats.length ? mediumFormats : info.formats;
            const quality = mediumFormats.length ? Quality.HighestVideo : Quality.LowestVideo;

            videoOptions = {
                format: chooseFormat(availableFormats, { quality, filter: videoFilter })
            };
        }

        await Promise.all([
            downloadStream(info, videoOptions, videoTemp),
            downloadStream(
                info,
                { quality: Quality.HighestAudio, filter: { hasAudio: true, hasVideo: false } },
                audioTemp
            )
        ]);

        await runFfmpeg([
            '-y',
            '-i', videoTemp,
            '-i', audioTemp,
            '-map', '0:v:0',
            '-map', '1:a:0',
            '-c:v', 'libx264',
            '-c:a', 'aac',
            '-shortest',
            '-movflags', '+faststart',
            videoOutput
        ]);

        await runFfmpeg([
            '-y',
            '-i', audioTemp,
            '-vn',
            '-c:a', 'aac',
            '-movflags', '+faststart',
            audioOutput
        ]);

        database[id] = {
            title: info.videoDetails.title,
            description: info.videoDetails.description || '',
            author: info.videoDetails.author.name,
            author_url: info.videoDetails.author.url,
            length: info.videoDetails.lengthSeconds,
            thumbnail_url: info.videoDetails.thumbnails[0]?.url || '',
            url: `/media/${id}.mp4`,
            aUrl: `/media/${id}.m4a`
        };
        database.save();
        completed = true;
    } finally {
        await Promise.all([
            fs.promises.rm(videoTemp, { force: true }),
            fs.promises.rm(audioTemp, { force: true }),
            completed
                ? Promise.resolve()
                : Promise.all([
                    fs.promises.rm(videoOutput, { force: true }),
                    fs.promises.rm(audioOutput, { force: true })
                ])
        ]);
    }
}

async function getOrBuildLocalMedia(id) {
    const videoFile = path.join(mediaDirectory, `${id}.mp4`);
    if (database[id]?.url?.startsWith('/media/') && fs.existsSync(videoFile))
        return;

    if (!processing.has(id))
        processing.set(id, buildLocalMedia(id).finally(() => processing.delete(id)));

    await processing.get(id);
}

function serveFile(req, res, filePath, contentType) {
    fs.stat(filePath, (err, stats) => {
        if (err || !stats.isFile()) {
            res.writeHead(404);
            res.end('File not found');
            return;
        }

        const range = req.headers.range;
        res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader('Content-Type', contentType);

        if (range) {
            const match = /^bytes=(\d*)-(\d*)$/.exec(range);
            if (!match) {
                res.writeHead(416, { 'Content-Range': `bytes */${stats.size}` });
                res.end();
                return;
            }

            const start = match[1] ? Number(match[1]) : 0;
            const end = match[2] ? Number(match[2]) : stats.size - 1;
            if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || end >= stats.size) {
                res.writeHead(416, { 'Content-Range': `bytes */${stats.size}` });
                res.end();
                return;
            }

            res.writeHead(206, {
                'Content-Range': `bytes ${start}-${end}/${stats.size}`,
                'Content-Length': end - start + 1
            });
            fs.createReadStream(filePath, { start, end }).pipe(res);
            return;
        }

        res.writeHead(200, { 'Content-Length': stats.size });
        fs.createReadStream(filePath).pipe(res);
    });
}

http.createServer((req, res) => {
    let data = '';
    req.on('data', c => data += c);

    req.on('end', async () => {
        let url = new URL(req.url, `http://${req.headers.host}`);

        if (url.pathname == '/')
            return redirect(res, '/client/index.html'); // home page
        else if (url.pathname == '/database') {
            res.write(JSON.stringify(
                database,
                (key, value) => {
                    if (key == 'save') return undefined;
                    else return value;
                }
            ));
            return res.end();
        } else if (url.pathname.startsWith('/client')) {
            // static client files
            res.write(fs.readFileSync('.' + url.pathname, 'utf-8'));
            return res.end();
        } else if (url.pathname.startsWith('/media/')) {
            const mediaMatch = /^\/media\/([a-zA-Z0-9_-]+)\.(mp4|m4a)$/.exec(url.pathname);
            if (!mediaMatch) {
                res.writeHead(404);
                res.end('File not found');
                return;
            }

            const filePath = path.join(mediaDirectory, `${mediaMatch[1]}.${mediaMatch[2]}`);
            serveFile(
                req,
                res,
                filePath,
                mediaMatch[2] === 'mp4' ? 'video/mp4' : 'audio/mp4'
            );
            return;
        } else if (url.pathname.startsWith('/watch'))
            // video param, use for simple replace Youtube links
            url = new URL('/' + url.searchParams.get('v'), `http://${req.headers.host}`);
        else if (url.pathname.startsWith('/expire/')) {
            // essentially a delete option
            let id = url.pathname.split('/')[2];
            console.log('[Expire] ' + id)
            database[id] = undefined;
            database.save();
            await Promise.all([
                fs.promises.rm(path.join(mediaDirectory, `${id}.mp4`), { force: true }),
                fs.promises.rm(path.join(mediaDirectory, `${id}.m4a`), { force: true })
            ]);
            return res.end();
        }

        // id handling
        let id = url.pathname.slice(1); // slice the slash

        // validate id
        if (!parseVideoId(id)) {
            res.writeHead(404, 'URL not found');
            res.write('URL not found');
            return res.end();
        }

        try {
            console.log('[Download and merge] ' + id);
            await getOrBuildLocalMedia(id);
            return redirect(res, `/client/index.html#` + id);
        } catch (err) {
            console.error(`[Download failed] ${id}`, err);
            res.writeHead(500);
            res.end('Could not download and merge this video');
        }
    })
}).listen(8080);