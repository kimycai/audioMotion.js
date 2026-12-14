/**
 * Automatic spectrum video export.
 * Captures the live analyzer, OSD and background video together with player audio.
 * The first version records in real time and exports WebM where supported.
 */
export function initVideoExport( { getAudioContext, getAudioElement, getAnalyzerCanvas, getOverlayCanvas, getBackgroundVideo, getIsMicInput } ) {
	const trigger = document.querySelector( '#btn_video_export' );
	if ( ! trigger )
		return;

	const panel = document.createElement( 'div' );
	panel.className = 'video-export-panel';
	panel.innerHTML = `
		<div class="video-export-dialog" role="dialog" aria-modal="true" aria-labelledby="video-export-title">
			<button class="video-export-close" type="button" aria-label="Close">×</button>
			<h2 id="video-export-title">Export spectrum video</h2>
			<p>Automatically play the current track from the beginning and record its spectrum.</p>
			<label>Video size
				<select class="video-export-size">
					<option value="1920x1080">1920 × 1080 (Full HD)</option>
					<option value="1280x720">1280 × 720 (HD)</option>
				</select>
			</label>
			<label>Frame rate
				<select class="video-export-fps">
					<option value="30">30 FPS</option>
					<option value="60">60 FPS</option>
				</select>
			</label>
			<p class="video-export-status" aria-live="polite">Ready</p>
			<div class="video-export-actions">
				<button class="video-export-start" type="button">Start export</button>
				<button class="video-export-cancel" type="button" disabled>Cancel</button>
			</div>
		</div>`;
	document.body.append( panel );

	const sizeSelect = panel.querySelector( '.video-export-size' );
	const fpsSelect = panel.querySelector( '.video-export-fps' );
	const status = panel.querySelector( '.video-export-status' );
	const startButton = panel.querySelector( '.video-export-start' );
	const cancelButton = panel.querySelector( '.video-export-cancel' );
	let recorder = null;
	let animationFrame = 0;
	let outputStream = null;
	let chunks = [];
	let activeAudio = null;
	let stoppedByUser = false;

	const closePanel = () => {
		if ( recorder && recorder.state !== 'inactive' )
			stopRecording( true );
		panel.classList.remove( 'visible' );
	};

	const cleanup = () => {
		cancelAnimationFrame( animationFrame );
		if ( outputStream )
			outputStream.getTracks().forEach( track => track.stop() );
		if ( activeAudio )
			activeAudio.removeEventListener( 'ended', onTrackEnded );
		outputStream = activeAudio = null;
		recorder = null;
		startButton.disabled = false;
		cancelButton.disabled = true;
	};

	const onTrackEnded = () => stopRecording( false );

	function stopRecording( cancelled ) {
		if ( ! recorder || recorder.state === 'inactive' )
			return;
		stoppedByUser = cancelled;
		if ( cancelled && activeAudio )
			activeAudio.pause();
		recorder.stop();
	}

	function drawFrame( context, canvas, analyzer, overlay, background ) {
		context.fillStyle = '#080808';
		context.fillRect( 0, 0, canvas.width, canvas.height );
		if ( background && background.readyState >= 2 ) {
			try {
				const videoUrl = new URL( background.currentSrc || background.src, location.href );
				if ( videoUrl.origin === location.origin || videoUrl.protocol === 'blob:' ) {
					const scale = Math.max( canvas.width / background.videoWidth, canvas.height / background.videoHeight );
					const width = background.videoWidth * scale, height = background.videoHeight * scale;
					context.drawImage( background, ( canvas.width - width ) / 2, ( canvas.height - height ) / 2, width, height );
				}
			}
			catch( error ) { /* Skip backgrounds that cannot be safely composited. */ }
		}
		if ( analyzer )
			context.drawImage( analyzer, 0, 0, canvas.width, canvas.height );
		if ( overlay )
			context.drawImage( overlay, 0, 0, canvas.width, canvas.height );
		animationFrame = requestAnimationFrame( () => drawFrame( context, canvas, analyzer, overlay, background ) );
	}

	async function startRecording() {
		const audioContext = getAudioContext();
		const audioElement = getAudioElement();
		const captureAudio = audioElement && ( audioElement.captureStream || audioElement.mozCaptureStream );
		const analyzer = getAnalyzerCanvas();
		const overlay = getOverlayCanvas();

		if ( getIsMicInput && getIsMicInput() ) {
			status.textContent = 'Switch back to the player source before exporting a song.';
			return;
		}
		if ( ! audioElement || ! audioElement.src || ! Number.isFinite( audioElement.duration ) ) {
			status.textContent = 'Load a track in the player before exporting.';
			return;
		}
		if ( ! captureAudio ) {
			status.textContent = 'This browser cannot capture audio from the player element.';
			return;
		}
		if ( ! analyzer || typeof analyzer.captureStream !== 'function' ) {
			status.textContent = 'The analyzer canvas is not ready for capture.';
			return;
		}
		if ( typeof MediaRecorder === 'undefined' ) {
			status.textContent = 'This browser does not support MediaRecorder.';
			return;
		}

		const mimeType = [ 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm' ]
			.find( type => MediaRecorder.isTypeSupported( type ) );
		if ( ! mimeType ) {
			status.textContent = 'No supported WebM recording format was found.';
			return;
		}

		const [ width, height ] = sizeSelect.value.split( 'x' ).map( Number );
		const fps = Number( fpsSelect.value );
		const canvas = document.createElement( 'canvas' );
		canvas.width = width;
		canvas.height = height;
		const context = canvas.getContext( '2d' );
		let canvasStream;

		try {
			canvasStream = canvas.captureStream( fps );
			await audioContext.resume();
			const mediaStream = captureAudio.call( audioElement );
			const audioTracks = mediaStream.getAudioTracks();
			if ( ! audioTracks.length )
				throw new Error( 'The player did not provide an audio capture track.' );
			outputStream = new MediaStream( [ ...canvasStream.getVideoTracks(), ...audioTracks ] );
			chunks = [];
			stoppedByUser = false;
			activeAudio = audioElement;
			activeAudio.addEventListener( 'ended', onTrackEnded, { once: true } );
			recorder = new MediaRecorder( outputStream, { mimeType, videoBitsPerSecond: 8000000, audioBitsPerSecond: 192000 } );
			recorder.addEventListener( 'dataavailable', event => {
				if ( event.data && event.data.size )
					chunks.push( event.data );
			});
			recorder.addEventListener( 'stop', () => {
				const wasCancelled = stoppedByUser;
				cleanup();
				if ( wasCancelled ) {
					status.textContent = 'Export cancelled.';
					return;
				}
				const blob = new Blob( chunks, { type: mimeType } );
				if ( ! blob.size ) {
					status.textContent = 'No video data was recorded.';
					return;
				}
				const url = URL.createObjectURL( blob );
				const link = document.createElement( 'a' );
				link.href = url;
				link.download = 'audioMotion-spectrum.webm';
				link.click();
				setTimeout( () => URL.revokeObjectURL( url ), 60000 );
				status.textContent = 'Export complete. Your WebM download has started.';
			}, { once: true } );

			drawFrame( context, canvas, analyzer, overlay, getBackgroundVideo() );
			recorder.start( 1000 );
			startButton.disabled = true;
			cancelButton.disabled = false;
			status.textContent = 'Exporting from the beginning…';
			activeAudio.currentTime = 0;
			await activeAudio.play();
		}
		catch( error ) {
			if ( recorder && recorder.state !== 'inactive' ) {
				stoppedByUser = true;
				recorder.stop();
			}
			else {
				cleanup();
				status.textContent = `Could not start export: ${error.message}`;
			}
		}
	}

	trigger.addEventListener( 'click', event => {
		event.preventDefault();
		panel.classList.add( 'visible' );
	});
	panel.querySelector( '.video-export-close' ).addEventListener( 'click', closePanel );
	panel.addEventListener( 'click', event => {
		if ( event.target === panel )
			closePanel();
	});
	startButton.addEventListener( 'click', startRecording );
	cancelButton.addEventListener( 'click', () => stopRecording( true ) );
}
