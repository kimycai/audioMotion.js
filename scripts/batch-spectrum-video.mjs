#!/usr/bin/env node
/**
 * Batch-render audioMotion spectrum videos with headless Chromium.
 *
 * Usage:
 *   node scripts/batch-spectrum-video.mjs <audio files or folders...> [options]
 *
 * Options:
 *   --out <dir>        Output directory (default: ./batch-output)
 *   --format <ext>     mp4 (default) or webm
 *   --res <height>     Export resolution: 1080 / 720 / 480 / native (default: 1080)
 *   --fps <n>          Frame rate: 60 / 30 / 24 (default: 30)
 *   --bitrate <n>      Video bitrate in Mbps; 0 = auto (default: 0)
 *   --width <px>       Browser viewport width (default: 1920)
 *   --height <px>      Browser viewport height (default: 1080)
 *   --chrome <path>    Chrome/Chromium executable path
 *   --keep-webm        Keep the intermediate WebM when converting to MP4
 *   --headful          Show the browser window (debugging)
 *   --verbose          Print page console messages
 *   --help             Show this help
 */

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const ROOT = path.resolve( path.dirname( fileURLToPath( import.meta.url ) ), '..' );
const PUBLIC_DIR = path.join( ROOT, 'public' );
const AUDIO_EXTENSIONS = new Set( [ '.mp3', '.flac', '.m4a', '.aac', '.ogg', '.opus', '.wav', '.wma' ] );

const MIME_TYPES = {
	'.html': 'text/html; charset=utf-8',
	'.js'  : 'text/javascript; charset=utf-8',
	'.css' : 'text/css; charset=utf-8',
	'.json': 'application/json; charset=utf-8',
	'.yaml': 'text/yaml; charset=utf-8',
	'.yml' : 'text/yaml; charset=utf-8',
	'.txt' : 'text/plain; charset=utf-8',
	'.m3u' : 'application/vnd.apple.mpegurl',
	'.m3u8': 'application/vnd.apple.mpegurl',
	'.png' : 'image/png',
	'.jpg' : 'image/jpeg',
	'.jpeg': 'image/jpeg',
	'.webp': 'image/webp',
	'.avif': 'image/avif',
	'.gif' : 'image/gif',
	'.svg' : 'image/svg+xml',
	'.ico' : 'image/x-icon',
	'.mp3' : 'audio/mpeg',
	'.m4a' : 'audio/mp4',
	'.aac' : 'audio/aac',
	'.flac': 'audio/flac',
	'.ogg' : 'audio/ogg',
	'.opus': 'audio/opus',
	'.wav' : 'audio/wav',
	'.mp4' : 'video/mp4',
	'.webm': 'video/webm',
	'.woff': 'font/woff',
	'.woff2': 'font/woff2',
	'.ttf' : 'font/ttf'
};

function printHelp() {
	console.log(`
批量生成 audioMotion 频谱视频（Headless Chromium）

用法:
  node scripts/batch-spectrum-video.mjs <文件或目录...> [选项]

选项:
  --out <目录>      输出目录，默认 ./batch-output
  --format <格式>   mp4（默认）或 webm
  --res <高度>      1080 / 720 / 480 / native，默认 1080
  --fps <帧率>      60 / 30 / 24，默认 30
  --bitrate <Mbps>  视频码率，0 表示自动，默认 0
  --width <像素>    浏览器视口宽度，默认 1920
  --height <像素>   浏览器视口高度，默认 1080
  --chrome <路径>   指定 Chrome/Chromium 可执行文件
  --keep-webm       转 MP4 时保留中间 WebM
  --headful         显示浏览器窗口（调试用）
  --verbose         输出页面控制台日志
  --help            显示帮助

示例:
  node scripts/batch-spectrum-video.mjs music/ -out batch-output
  node scripts/batch-spectrum-video.mjs a.mp3 b.flac --format webm --fps 60
`);
}

function parseArgs( argv ) {
	const options = {
		inputs: [],
		out: path.join( ROOT, 'batch-output' ),
		format: 'mp4',
		res: '1080',
		fps: '30',
		bitrate: '0',
		width: 1920,
		height: 1080,
		chrome: '',
		keepWebm: false,
		headful: false,
		verbose: false
	};

	for ( let i = 0; i < argv.length; i++ ) {
		const arg = argv[ i ];
		const next = () => {
			if ( i + 1 >= argv.length )
				throw new Error( `${ arg } 需要一个值` );
			return argv[ ++i ];
		};

		switch ( arg ) {
			case '--out': options.out = path.resolve( next() ); break;
			case '--format': options.format = next().toLowerCase(); break;
			case '--res': options.res = next(); break;
			case '--fps': options.fps = next(); break;
			case '--bitrate': options.bitrate = next(); break;
			case '--width': options.width = +next(); break;
			case '--height': options.height = +next(); break;
			case '--chrome': options.chrome = path.resolve( next() ); break;
			case '--keep-webm': options.keepWebm = true; break;
			case '--headful': options.headful = true; break;
			case '--verbose': options.verbose = true; break;
			case '--help': case '-h': printHelp(); process.exit( 0 ); break;
			default:
				if ( arg.startsWith( '--' ) )
					throw new Error( `未知选项: ${ arg }` );
				options.inputs.push( path.resolve( arg ) );
		}
	}

	if ( ! [ 'mp4', 'webm' ].includes( options.format ) )
		throw new Error( '--format 只支持 mp4 或 webm' );
	if ( ! [ '1080', '720', '480', 'native' ].includes( options.res ) )
		throw new Error( '--res 只支持 1080 / 720 / 480 / native' );
	if ( ! [ '60', '30', '24' ].includes( options.fps ) )
		throw new Error( '--fps 只支持 60 / 30 / 24' );
	if ( ! Number.isFinite( options.width ) || options.width < 640 || ! Number.isFinite( options.height ) || options.height < 360 )
		throw new Error( '--width / --height 数值无效' );

	return options;
}

function collectAudioFiles( inputs ) {
	const files = [];

	const walk = entry => {
		const stat = fs.statSync( entry );
		if ( stat.isDirectory() ) {
			for ( const name of fs.readdirSync( entry ).sort() ) {
				if ( name.startsWith( '.' ) )
					continue;
				walk( path.join( entry, name ) );
			}
		}
		else if ( AUDIO_EXTENSIONS.has( path.extname( entry ).toLowerCase() ) )
			files.push( entry );
	};

	for ( const input of inputs ) {
		if ( ! fs.existsSync( input ) )
			throw new Error( `输入不存在: ${ input }` );
		walk( input );
	}

	return files;
}

function startStaticServer( root ) {
	const server = http.createServer( ( req, res ) => {
		try {
			const urlPath = decodeURIComponent( new URL( req.url, 'http://localhost' ).pathname );
			const relative = urlPath === '/' ? 'index.html' : urlPath.replace( /^\/+/, '' );
			const filePath = path.resolve( root, relative );

			if ( ! filePath.startsWith( root + path.sep ) || ! fs.existsSync( filePath ) || fs.statSync( filePath ).isDirectory() ) {
				res.writeHead( 404, { 'Content-Type': 'text/plain; charset=utf-8' } );
				res.end( 'Not found' );
				return;
			}

			const type = MIME_TYPES[ path.extname( filePath ).toLowerCase() ] || 'application/octet-stream';
			res.writeHead( 200, {
				'Content-Type': type,
				'Cache-Control': 'no-store'
			} );
			fs.createReadStream( filePath ).pipe( res );
		}
		catch ( error ) {
			res.writeHead( 500, { 'Content-Type': 'text/plain; charset=utf-8' } );
			res.end( String( error ) );
		}
	} );

	return new Promise( ( resolve, reject ) => {
		server.once( 'error', reject );
		server.listen( 0, '127.0.0.1', () => {
			resolve( {
				server,
				port: server.address().port,
				close: () => new Promise( done => server.close( done ) )
			} );
		} );
	} );
}

function findChrome( explicitPath ) {
	const candidates = [
		explicitPath,
		process.env.CHROME_PATH,
		process.env.PUPPETEER_EXECUTABLE_PATH,
		'/usr/bin/google-chrome',
		'/usr/bin/google-chrome-stable',
		'/usr/bin/chromium',
		'/usr/bin/chromium-browser',
		'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
	].filter( Boolean );

	for ( const candidate of candidates ) {
		if ( fs.existsSync( candidate ) )
			return candidate;
	}

	const puppeteerCache = path.join( os.homedir(), '.cache', 'puppeteer', 'chrome' );
	if ( fs.existsSync( puppeteerCache ) ) {
		const versions = fs.readdirSync( puppeteerCache ).sort().reverse();
		for ( const version of versions ) {
			for ( const relative of [ 'chrome-linux64/chrome', 'chrome-linux/chrome' ] ) {
				const candidate = path.join( puppeteerCache, version, relative );
				if ( fs.existsSync( candidate ) )
					return candidate;
			}
		}
	}

	throw new Error( '未找到 Chrome/Chromium，请用 --chrome <路径> 或 CHROME_PATH 指定' );
}

function sleep( ms ) {
	return new Promise( resolve => setTimeout( resolve, ms ) );
}

async function waitForDownloadedFile( dir, timeoutMs ) {
	const deadline = Date.now() + timeoutMs;
	let lastSize = -1;
	let stableSince = 0;

	while ( Date.now() < deadline ) {
		const files = fs.readdirSync( dir ).filter( name => ! name.endsWith( '.crdownload' ) );
		if ( files.length ) {
			const file = path.join( dir, files[ 0 ] );
			const size = fs.statSync( file ).size;
			if ( size > 0 && size === lastSize ) {
				if ( ! stableSince )
					stableSince = Date.now();
				if ( Date.now() - stableSince > 800 )
					return file;
			}
			else {
				lastSize = size;
				stableSince = 0;
			}
		}
		await sleep( 400 );
	}

	throw new Error( '等待视频下载超时' );
}

function transcodeToMp4( webmPath, mp4Path ) {
	const result = spawnSync( 'ffmpeg', [
		'-y',
		'-i', webmPath,
		'-c:v', 'libx264',
		'-preset', 'medium',
		'-crf', '18',
		'-pix_fmt', 'yuv420p',
		'-c:a', 'aac',
		'-b:a', '192k',
		'-movflags', '+faststart',
		mp4Path
	], { stdio: 'inherit' } );

	if ( result.error )
		throw new Error( `无法执行 ffmpeg: ${ result.error.message }` );
	if ( result.status !== 0 )
		throw new Error( `ffmpeg 转码失败（退出码 ${ result.status }）` );
}

async function recordFile( browser, serverPort, file, options ) {
	const downloadDir = fs.mkdtempSync( path.join( os.tmpdir(), 'am-download-' ) );
	const page = await browser.newPage();

	try {
		await page.setViewport( {
			width: options.width,
			height: options.height,
			deviceScaleFactor: 1
		} );

		page.on( 'pageerror', error => console.error( `  [页面错误] ${ error.message }` ) );
		if ( options.verbose )
			page.on( 'console', message => console.log( `  [页面] ${ message.text() }` ) );

		// Force the legacy <input type="file"> upload path and keep the page "visible"
		// so the export's visibilitychange guard does not stop the recording.
		await page.evaluateOnNewDocument( () => {
			try {
				Object.defineProperty( window, 'showDirectoryPicker', { configurable: true, value: undefined } );
			} catch ( error ) {}
			try {
				Object.defineProperty( document, 'hidden', { configurable: true, get: () => false } );
				Object.defineProperty( document, 'visibilityState', { configurable: true, get: () => 'visible' } );
			} catch ( error ) {}
		} );

		const client = await page.createCDPSession();
		await client.send( 'Page.setDownloadBehavior', {
			behavior: 'allow',
			downloadPath: downloadDir
		} );

		await page.goto( `http://127.0.0.1:${ serverPort }/`, {
			waitUntil: 'domcontentloaded',
			timeout: 60000
		} );

		await page.waitForSelector( '#btn_export', { timeout: 30000 } );
		await page.waitForSelector( '#local_file', { timeout: 30000 } );

		const input = await page.$('#local_file');
		await input.uploadFile( file );

		await page.waitForFunction(
			() => document.querySelectorAll( '#playlist li' ).length > 0,
			{ timeout: 60000 }
		);

		await page.waitForFunction( () => {
			const players = [ ...document.querySelectorAll( 'video[id^="player"]' ) ];
			return players.some( player => Number.isFinite( player.duration ) && player.duration > 0 );
		}, { timeout: 60000 } );

		const duration = await page.evaluate( () => {
			const players = [ ...document.querySelectorAll( 'video[id^="player"]' ) ];
			return Math.max( 0, ...players.map( player => Number.isFinite( player.duration ) ? player.duration : 0 ) );
		} );

		await page.evaluate( ( settings ) => {
			const setValue = ( id, value ) => {
				const element = document.getElementById( id );
				if ( ! element )
					throw new Error( `未找到导出控件 #${ id }` );
				element.value = value;
				element.dispatchEvent( new Event( 'change', { bubbles: true } ) );
			};
			setValue( 'export_res', settings.res );
			setValue( 'export_fps', settings.fps );
			setValue( 'export_bitrate', settings.bitrate === '0' ? '0' : String( Number( settings.bitrate ) * 1000000 ) );
			setValue( 'export_autostop', 'track' );
		}, { res: options.res, fps: options.fps, bitrate: options.bitrate } );

		await page.click( '#btn_play' );
		await page.waitForFunction( () => {
			const players = [ ...document.querySelectorAll( 'video[id^="player"]' ) ];
			return players.some( player => ! player.paused && player.currentTime > 0 );
		}, { timeout: 30000 } );

		// Give the analyzer a moment to render before the first captured frame.
		await sleep( 600 );

		const downloadPromise = page.waitForEvent( 'download', {
			timeout: Math.max( 120000, ( duration + 120 ) * 1000 )
		} );

		await page.click( '#btn_export' );
		await page.waitForFunction(
			() => document.querySelector( '#btn_export a' )?.textContent.trim() === 'Stop',
			{ timeout: 30000 }
		);

		console.log( `  录制中 (${ duration.toFixed( 1 ) }s)...` );

		let downloadedPath;
		try {
			const download = await downloadPromise;
			downloadedPath = await download.path();
		}
		catch ( error ) {
			// Some headless builds do not emit the download event for anchor downloads.
			downloadedPath = await waitForDownloadedFile( downloadDir, Math.max( 120000, ( duration + 120 ) * 1000 ) );
		}

		if ( ! downloadedPath || ! fs.existsSync( downloadedPath ) )
			downloadedPath = await waitForDownloadedFile( downloadDir, 30000 );

		return { downloadedPath, duration };
	}
	finally {
		await page.close().catch( () => {} );
		fs.rmSync( downloadDir, { recursive: true, force: true } );
	}
}

async function main() {
	const options = parseArgs( process.argv.slice( 2 ) );

	if ( ! options.inputs.length ) {
		printHelp();
		process.exit( 1 );
	}

	const files = collectAudioFiles( options.inputs );
	if ( ! files.length )
		throw new Error( '没有找到可处理的音频文件' );

	fs.mkdirSync( options.out, { recursive: true } );

	const chromePath = findChrome( options.chrome );
	const server = await startStaticServer( PUBLIC_DIR );

	console.log( `Chrome: ${ chromePath }` );
	console.log( `输出目录: ${ options.out }` );
	console.log( `共 ${ files.length } 个音频文件\n` );

	let browser;
	try {
		for ( let index = 0; index < files.length; index++ ) {
			const file = files[ index ];
			const name = path.basename( file, path.extname( file ) ).replace( /[\\/:*?"<>|]+/g, '_' );
			const webmPath = path.join( options.out, `${ name }.webm` );
			const finalPath = path.join( options.out, `${ name }.${ options.format }` );

			console.log( `[${ index + 1 }/${ files.length }] ${ path.basename( file ) }` );

			const userDataDir = fs.mkdtempSync( path.join( os.tmpdir(), 'am-profile-' ) );
			try {
				browser = await puppeteer.launch( {
					executablePath: chromePath,
					headless: options.headful ? false : true,
					acceptDownloads: true,
					userDataDir,
					defaultViewport: null,
					args: [
						'--no-sandbox',
						'--disable-dev-shm-usage',
						'--autoplay-policy=no-user-gesture-required',
						'--mute-audio',
						'--hide-scrollbars',
						'--disable-background-timer-throttling',
						'--disable-backgrounding-occluded-windows',
						'--disable-renderer-backgrounding',
						'--disable-features=CalculateNativeWinOcclusion,IntensiveWakeUpThrottling',
						`--window-size=${ options.width },${ options.height }`
					]
				} );

				const { downloadedPath } = await recordFile( browser, server.port, file, options );

				let resultPath = downloadedPath;
				if ( options.format === 'mp4' ) {
					transcodeToMp4( downloadedPath, finalPath );
					resultPath = finalPath;
					if ( options.keepWebm )
						fs.copyFileSync( downloadedPath, webmPath );
				}
				else {
					fs.copyFileSync( downloadedPath, finalPath );
					resultPath = finalPath;
				}

				console.log( `  完成: ${ resultPath }\n` );
			}
			finally {
				if ( browser )
					await browser.close().catch( () => {} );
				browser = null;
				fs.rmSync( userDataDir, { recursive: true, force: true } );
			}
		}
	}
	finally {
		await server.close();
	}
}

main().catch( error => {
	console.error( `\n错误: ${ error.message }` );
	process.exit( 1 );
} );
