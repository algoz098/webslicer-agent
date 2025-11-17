// import { createBambuClient } from './bambu-client.js';
import express from 'express'
import http from 'http'
import WebSocket from 'ws'
import axios from 'axios'
import fs from 'fs'
import path from 'path'
import os from 'os'
import FormData from 'form-data'
import { captureBambuSnapshot } from './bambu-camera.js'
import {createBambuClient } from './bambu-client.js'
import { initGo2rtcIfManaged, registerGo2rtcStream, unregisterGo2rtcStream } from './go2rtc-manager.js'
// const { createBambuClient } = require('./bambu-client');
import { BambuPrinter } from 'bambu-js';

let printers = null;
const host = process.env.HOST || 'https://3d-api.arcode.online'
// const host = 'http://localhost:3031'
// const host = process.env.HOST || 'http://localhost:3030'
const user = 'system@arcode.online'
// const user = process.env.USER || 'system@arcode.online'
const password = process.env.PASSWORD || '@83421!artur'
let remoteToken = ''
let updating = false
let slicerUrl = null

// Cache para snapshots das impressoras Bambu
const bambuSnapshotCache = new Map();

// Controle de falhas para snapshots das impressoras Bambu
const bambuSnapshotFailures = new Map();

// Cache para snapshots das impressoras K2 (via go2rtc)
const k2SnapshotCache = new Map();

// Controle de falhas para snapshots das impressoras K2 (via go2rtc)
const k2SnapshotFailures = new Map();

// Configurações para controle de falhas de snapshot (Bambu e K2)
const MAX_CONSECUTIVE_FAILURES = 6;
const COOLDOWN_PERIOD_MINUTES = 3;

// Idade máxima do snapshot em cache antes de considerar indisponível (em milissegundos)
const MAX_SNAPSHOT_AGE_MS = 10000; // 10 segundos

// Função auxiliar para verificar se é impressora Bambu
function isBambuPrinter(type) {
	return type === 'bambu' || type === 'a1 mini 0.4' || type === 'a1 0.4';
}


// Base URL do servidor go2rtc (ex: http://go2rtc:1984)
// Obrigatorio para camera K2; sem isso a captura vai falhar explicitamente.

function getGo2rtcBaseUrl() {
	const baseUrl = process.env.GO2RTC_BASE_URL;
	if (!baseUrl) {
		throw new Error('GO2RTC_BASE_URL nao configurada. Configure a URL do servidor go2rtc.');
	}
	// Remover eventual barra final para evitar "//" na URL.
	return baseUrl.replace(/\/$/, '');
}

// Monta a especificacao de stream WebRTC da K2 entendida pelo go2rtc.
// Usa o formato oficial: webrtc:http://<ip>:8000/call/webrtc_local#format=creality
function buildK2Go2rtcSource(ip) {
	return `webrtc:http://${ip}:8000/call/webrtc_local#format=creality`;
}

// Gera nome de stream único para a impressora K2
function getK2StreamName(printer) {
	// Sanitizar o IP para usar como nome de stream (substituir . por _)
	const sanitizedIp = printer.host.replace(/\./g, '_');
	return `k2_${sanitizedIp}`;
}

async function captureK2SnapshotViaGo2rtc(printer) {
	const baseUrl = getGo2rtcBaseUrl();

	// Verificar se o stream está registrado
	const streamName = getK2StreamName(printer);
	const useRegisteredStream = printer.k2StreamRegistered === true;

	let url;
	let timeout;

	if (useRegisteredStream) {
		// Usar stream registrado (rápido)
		url = `${baseUrl}/api/frame.jpeg?src=${encodeURIComponent(streamName)}`;
		timeout = 5000;
	} else {
		// Usar source dinâmico (lento mas funciona)
		const dynamicSource = buildK2Go2rtcSource(printer.host);
		url = `${baseUrl}/api/frame.jpeg?src=${encodeURIComponent(dynamicSource)}`;
		timeout = 15000;
	}

	try {
		const response = await axios.get(url, {
			responseType: 'arraybuffer',
			timeout: timeout,
			maxRedirects: 0,
			validateStatus: (status) => status === 200,
		});

		if (!response.data || response.data.byteLength === 0) {
			throw new Error('go2rtc retornou resposta vazia');
		}

		return Buffer.from(response.data);
	} catch (error) {
		// Se falhar com stream registrado, tentar com source dinâmico como fallback
		if (useRegisteredStream && (error.response?.status === 404 || error.response?.status === 500)) {
			console.warn(`> Stream ${streamName} falhou, usando source dinâmico como fallback...`);
			printer.k2StreamRegistered = false; // Marcar como não registrado para próximas tentativas

			const dynamicSource = buildK2Go2rtcSource(printer.host);
			const fallbackUrl = `${baseUrl}/api/frame.jpeg?src=${encodeURIComponent(dynamicSource)}`;

			const retryResponse = await axios.get(fallbackUrl, {
				responseType: 'arraybuffer',
				timeout: 15000, // Timeout maior para handshake WebRTC
				maxRedirects: 0,
				validateStatus: (status) => status === 200,
			});

			if (!retryResponse.data || retryResponse.data.byteLength === 0) {
				throw new Error('go2rtc retornou resposta vazia (fallback)');
			}

			return Buffer.from(retryResponse.data);
		}

		// Melhorar mensagens de erro para diagnóstico
		if (error.code === 'ECONNRESET') {
			throw new Error(`Conexão resetada - WebRTC handshake pode ter falhado`);
		} else if (error.code === 'ETIMEDOUT' || error.code === 'ECONNABORTED') {
			throw new Error(`Timeout ao capturar snapshot - K2 pode estar offline`);
		} else if (error.response) {
			throw new Error(`go2rtc respondeu status ${error.response.status}: ${error.response.statusText}`);
		} else {
			throw new Error(`Erro ao capturar snapshot: ${error.message}`);
		}
	}
}

async function updateRemotePrinters() {
	if (updating) return
	// if (!updating) return
	updating = true
	let promises = []
	for (const printer of printers) {

		promises.push(
			remoteApi('PATCH', `printers/${printer._id}`, null, {data: printer.state, state: printer.state, meta: printer.meta})
			// .then(e => {
			// 	console.log('---- printer updated ----')
			// 	console.log(JSON.stringify(printer.state, null, 2));
			// 	console.log('>>>> ', printer.name)
			// 	console.log('---- ')
			// })
			.catch(error => {
				console.log('--- error updating state of printer ----')
				console.log(JSON.stringify(printer.state, null, 2));
				console.log('>>>> ', printer.name)
				console.error(JSON.stringify(error.response.data, null, 2))
				console.log('---- ')
			})
		)
	}
	await Promise.all(promises)

	updating = false
}


async function connectToBambuPrinter(printer) {
	try {
		// Mapear o tipo para o deviceType correto
		let deviceType = 'A1';
		if (printer.type === 'a1 mini 0.4') {
			deviceType = 'A1MINI';
		} else if (printer.type === 'a1 0.4') {
			deviceType = 'A1';
		} else if (printer.model) {
			// Fallback para o comportamento antigo
			deviceType = printer.model.toUpperCase().split(' ').join('');
		}

		const host = printer.host;
		const config = {
			deviceType: deviceType,
			serial: printer.serial,
			host: printer.host,
			accessCode: printer.accessCode,
		};
		startBambuSnapshotCapture(printer);

		const client = createBambuClient(config);
		await client.tryConnection();

        await client.connect(() => {
			const data = client.getDevice();
			const rawStartTime = data.printJob.startTime;
			let timeElapsed = 0;
			if (rawStartTime) {
				const ts = Number.parseInt(rawStartTime, 10);
				if (!Number.isNaN(ts) && ts > 0) {
					// Bambu envia gcode_start_time em segundos desde epoch
					const startMs = ts < 10_000_000_000 ? ts * 1000 : ts;
					timeElapsed = Math.floor((Date.now() - startMs) / 1000);
				}
			}
			const printer = printers.find(p => p.host === host);
			if (!printer) {
				return;
			}
			const rawGcodeState = data.printJob.gcodeState || 'unknown';
			const normalizedGcodeState = typeof rawGcodeState === 'string'
				? rawGcodeState.toUpperCase()
				: String(rawGcodeState);
			const rawPrintStage = data.printJob.printStage;
			const normalizedPrintStage = rawPrintStage !== undefined && rawPrintStage !== null
				? String(rawPrintStage)
				: undefined;
			let mappedStatus = 'UNKNOWN';
			const isPrintingByGcode = normalizedGcodeState === 'RUNNING' || normalizedGcodeState === 'PREPARE';
			const isPrintingByStage = normalizedPrintStage === '2';
			if (isPrintingByGcode || isPrintingByStage) {
				mappedStatus = 'PRINTING';
			} else {
				switch (normalizedGcodeState) {
					case 'PAUSE':
						mappedStatus = 'PAUSED';
						break;
					case 'FINISH':
						mappedStatus = 'COMPLETED';
						break;
					case 'FAILED':
						mappedStatus = 'ERROR';
						break;
					case 'IDLE':
						mappedStatus = 'IDLE';
						break;
					default:
						mappedStatus = normalizedGcodeState || 'UNKNOWN';
						break;
				}
			}
			printer.state = {
				online: data?.info?.online || false,
				status: mappedStatus,
				progress: data.printJob.printPercentage,
				file: data.printJob.subtaskName,
				timeRemaining: data.printJob.remainingTime,
				timeElapsed,
				hotendTemp: data.temperature?.nozzleTemp,
				bedTemp: data.temperature?.bedTemp,
				// fanSpeed: data., ???? precisa implementar
				// fanHeatSpeed: data.,
				// chanberTemp: undefined,
				// filamentUsed: undefined,
				// chamberTempTarget: undefined,
				hotendTempTarget: data.temperature?.nozzleTargetTemp,
				bedTempTarget: data.temperature?.bedTargetTemp,
				// fanSpeedTarget: undefined,
				// chanberFanSpeedTarget: undefined,
				currentLayer: data.printJob.currentLayer,
				totalLayers: data.printJob.totalLayers,
			}


		});

        await client.refresh();

		printer.connection = client;
	} catch (error) {
		console.error( '> printer:', printer.name, "Error starting service:", error);
	}
}

async function startBambuSnapshotCapture(printer) {
	// Evitar múltiplos timeouts em caso de reconexão
	if (printer.snapshotTimeoutId) {
		return;
	}
	console.log(`> Starting automatic snapshot capture for Bambu printer: ${printer.name}`);

	// Inicializar controle de falhas para esta impressora
	if (!bambuSnapshotFailures.has(printer.host)) {
		bambuSnapshotFailures.set(printer.host, {
			count: 0,
			lastFailTime: null,
			isInCooldown: false
		});
	}

	const captureSnapshot = async () => {
		const failureInfo = bambuSnapshotFailures.get(printer.host);

		// Verificar se está em período de cooldown (10 minutos)
		if (failureInfo.isInCooldown) {
			const timeSinceLastFail = Date.now() - failureInfo.lastFailTime;
			const cooldownPeriod = COOLDOWN_PERIOD_MINUTES * 60 * 1000; // Converter minutos para ms

			if (timeSinceLastFail < cooldownPeriod) {
				// Ainda em cooldown, não tentar capturar
				return;
			} else {
				// Cooldown expirou, resetar contador de falhas
				failureInfo.isInCooldown = false;
				failureInfo.count = 0;
				console.log(`> Cooldown expirado para ${printer.name}, retomando capturas de snapshot`);
			}
		}

		// Se já atingiu 3 falhas, não executar mais até o cooldown
		if (failureInfo.count >= MAX_CONSECUTIVE_FAILURES) {
			if (!failureInfo.isInCooldown) {
				failureInfo.isInCooldown = true;
				failureInfo.lastFailTime = Date.now();
				console.log(`> ${printer.name}: ${MAX_CONSECUTIVE_FAILURES} falhas consecutivas detectadas. Pausando capturas por ${COOLDOWN_PERIOD_MINUTES} minutos.`);
			}
			return;
		}

		try {
			const imageData = await captureBambuSnapshot(printer.host, printer.accessCode);
			bambuSnapshotCache.set(printer.host, {
				data: imageData,
				timestamp: Date.now(),
				printerName: printer.name
			});

			// Reset contador de falhas em caso de sucesso
			failureInfo.count = 0;
			failureInfo.isInCooldown = false;

		} catch (error) {
			failureInfo.count++;
			failureInfo.lastFailTime = Date.now();

			// Só mostrar log se ainda não atingiu o limite
			if (failureInfo.count <= MAX_CONSECUTIVE_FAILURES) {
				console.error(`Error capturing snapshot for ${printer.name} (${failureInfo.count}/${MAX_CONSECUTIVE_FAILURES}):`, error.message);
			}

			// Após 3 falhas consecutivas, entrar em cooldown de 10 minutos
			if (failureInfo.count >= MAX_CONSECUTIVE_FAILURES && !failureInfo.isInCooldown) {
				failureInfo.isInCooldown = true;
				console.log(`> ${printer.name}: ${MAX_CONSECUTIVE_FAILURES} falhas consecutivas detectadas. Pausando capturas por ${COOLDOWN_PERIOD_MINUTES} minutos.`);
			}
		}
	};

	// Função recursiva para agendar próxima captura após a anterior terminar
	const scheduleNextCapture = async () => {
		await captureSnapshot();
		// Agendar próxima captura após 1 segundo
		printer.snapshotTimeoutId = setTimeout(scheduleNextCapture, 1000);
	};

	// Iniciar o ciclo de capturas
	scheduleNextCapture();
}

async function startK2SnapshotCapture(printer) {
	// Evitar múltiplos timeouts em caso de reconexão do WebSocket
	if (printer.snapshotTimeoutId) {
		return;
	}
	console.log(`> Starting automatic snapshot capture for K2 printer: ${printer.name}`);

	// Registrar stream no go2rtc para manter conexão WebRTC ativa
	const streamName = getK2StreamName(printer);
	const streamSource = buildK2Go2rtcSource(printer.host);

	console.log(`> Tentando registrar stream no go2rtc:`);
	console.log(`  - Nome: ${streamName}`);
	console.log(`  - Source: ${streamSource}`);

	const registered = await registerGo2rtcStream(streamName, streamSource);
	if (!registered) {
		console.error(`> ⚠️  Falha ao registrar stream ${streamName} no go2rtc.`);
		console.error(`> Snapshots usarão source dinâmico (mais lento, pode ter ECONNRESET)`);
		printer.k2StreamRegistered = false;
	} else {
		console.log(`> ✅ Stream ${streamName} registrado com sucesso!`);
		console.log(`> WebRTC ficará ativo permanentemente - snapshots serão rápidos`);
		printer.k2StreamRegistered = true;
	}

	// Inicializar controle de falhas para esta impressora K2
	if (!k2SnapshotFailures.has(printer.host)) {
		k2SnapshotFailures.set(printer.host, {
			count: 0,
			lastFailTime: null,
			isInCooldown: false,
		});
	}

	const captureSnapshot = async () => {
		const failureInfo = k2SnapshotFailures.get(printer.host);

		// Verificar se está em período de cooldown
		if (failureInfo.isInCooldown) {
			const timeSinceLastFail = Date.now() - failureInfo.lastFailTime;
			const cooldownPeriod = COOLDOWN_PERIOD_MINUTES * 60 * 1000;

			if (timeSinceLastFail < cooldownPeriod) {
				// Ainda em cooldown, não tentar capturar
				return;
			} else {
				// Cooldown expirado, resetar contador de falhas
				failureInfo.isInCooldown = false;
				failureInfo.count = 0;
				console.log(`> Cooldown expirado para K2 ${printer.name}, retomando capturas de snapshot`);
			}
		}

		// Se já atingiu o máximo de falhas consecutivas, não executar mais até o cooldown
		if (failureInfo.count >= MAX_CONSECUTIVE_FAILURES) {
			if (!failureInfo.isInCooldown) {
				failureInfo.isInCooldown = true;
				failureInfo.lastFailTime = Date.now();
				console.log(`> K2 ${printer.name}: ${MAX_CONSECUTIVE_FAILURES} falhas consecutivas detectadas. Pausando capturas por ${COOLDOWN_PERIOD_MINUTES} minutos.`);
			}
			return;
		}

		// Evitar concorrência de múltiplas capturas simultâneas
		if (printer.isK2CapturingSnapshot) {
			console.log(`> K2 ${printer.name}: Captura anterior ainda em andamento, pulando...`);
			return;
		}
		printer.isK2CapturingSnapshot = true;

		try {
			const imageData = await captureK2SnapshotViaGo2rtc(printer);
			k2SnapshotCache.set(printer.host, {
				data: imageData,
				timestamp: Date.now(),
				printerName: printer.name,
			});

			// Reset contador de falhas em caso de sucesso
			if (failureInfo.count > 0) {
				console.log(`> K2 ${printer.name}: Snapshot capturado com sucesso após ${failureInfo.count} falha(s)`);
			}
			failureInfo.count = 0;
			failureInfo.isInCooldown = false;
			failureInfo.lastSuccessTime = Date.now();
		} catch (error) {
			failureInfo.count++;
			failureInfo.lastFailTime = Date.now();

			// Só mostrar log detalhado se ainda não atingiu o limite
			if (failureInfo.count <= MAX_CONSECUTIVE_FAILURES) {
				console.error(`Error capturing K2 snapshot for ${printer.name} (${failureInfo.count}/${MAX_CONSECUTIVE_FAILURES}):`, error.message);
			}

			// Após atingir o limite, entrar em cooldown
			if (failureInfo.count >= MAX_CONSECUTIVE_FAILURES && !failureInfo.isInCooldown) {
				failureInfo.isInCooldown = true;
				console.log(`> K2 ${printer.name}: ${MAX_CONSECUTIVE_FAILURES} falhas consecutivas detectadas. Pausando capturas por ${COOLDOWN_PERIOD_MINUTES} minutos.`);
			}
		} finally {
			printer.isK2CapturingSnapshot = false;
		}
	};

	// Função recursiva para agendar próxima captura após a anterior terminar
	const scheduleNextCapture = async () => {
		await captureSnapshot();

		const failureInfo = k2SnapshotFailures.get(printer.host);

		// Intervalo adaptativo baseado em falhas:
		// - 0 falhas: 1 segundo (normal)
		// - 1-2 falhas: 3 segundos (dar tempo para K2/go2rtc se recuperarem)
		// - 3-5 falhas: 5 segundos (reduzir carga)
		// - Em cooldown: 10 segundos (apenas verificar se cooldown expirou)
		let nextInterval = 1000;

		if (failureInfo.isInCooldown) {
			nextInterval = 10000; // 10 segundos durante cooldown
		} else if (failureInfo.count >= 3) {
			nextInterval = 5000; // 5 segundos após 3+ falhas
		} else if (failureInfo.count >= 1) {
			nextInterval = 3000; // 3 segundos após 1-2 falhas
		}

		printer.snapshotTimeoutId = setTimeout(scheduleNextCapture, nextInterval);
	};

	// Iniciar o ciclo de capturas
	scheduleNextCapture();
}


async function connectToCrealityPrinter(printer) {
	return new Promise(async (resolve, reject) => {
		// Para K2, iniciar captura automática de snapshots via go2rtc (1 FPS)
		if (printer.type === 'k2') {
			startK2SnapshotCapture(printer);
		}

		const url = `http://${printer.host}:7125/access/oneshot_token`
		const token = await axios.get(url).then(e => e.data.result)

	    const { data } = await axios.get(
			`http://${printer.host}:7125/printer/objects/query?print_stats&extruder&heater_bed&fan&heater_fan&temperature_sensor&display_status&output_pin&virtual_sdcard`,
			{ params: { token } }
		);
		// printer.meta = {}
		// printer.meta.status = data.result.status.print_stats.state=== 'printing' ? 'printing' : 'idle'
		// printer.meta.filename = data.result.status.print_stats.filename
		// printer.meta.totalDuration = data.result.status.print_stats.total_duration
		// printer.meta.printDuration = data.result.status.print_stats.print_duration
		// printer.meta.filamentUsed = data.result.status.print_stats.filament_used
		// printer.meta.currentLayer = data.result.status.print_stats.current_layer
		// printer.meta.totalLayer = data.result.status.print_stats.total_layer

		printer.state = {
			online: true, // Se chegou até aqui, a impressora está online
			status: (data.result.status.print_stats.state || 'UNKNOWN').toUpperCase(),
			progress: data.result.status.virtual_sdcard?.progress ?
				(data.result.status.virtual_sdcard.progress * 100) : // virtual_sdcard tem prioridade
				(data.result.status.print_stats.state === 'PRINTING' ?
					(data.result.status.print_stats.print_duration / data.result.status.print_stats.total_duration * 100) :
					(printer.state?.progress ?? 0)), // Fallback para cálculo manual ou valor anterior
			file: data.result.status.print_stats.filename || printer.state?.file || undefined,
			timeRemaining: data.result.status.print_stats.state === 'PRINTING' &&
				data.result.status.print_stats.total_duration &&
				data.result.status.print_stats.print_duration
					? Math.round(
						(data.result.status.print_stats.total_duration - data.result.status.print_stats.print_duration) / 60
					)
					: (printer.state?.timeRemaining ?? undefined), // Manter tempo restante anterior
			timeElapsed: data.result.status.print_stats.print_duration || 0,
			hotendTemp: data.result.status.extruder?.temperature || undefined,
			bedTemp: data.result.status.heater_bed?.temperature || undefined,
			fanSpeed: data.result.status.output_pin?.fan0?.value || undefined, // K1 usa output_pin
			fanHeatSpeed: data.result.status.output_pin?.fan1?.value || undefined, // K1 usa output_pin
			chamberTemp: data.result.status.temperature_sensor?.chamber_temp?.temperature || undefined,
			filamentUsed: data.result.status.print_stats.filament_used || undefined,
			chamberTempTarget: data.result.status.temperature_sensor?.chamber_temp?.target || undefined,
			hotendTempTarget: data.result.status.extruder?.target || undefined,
			bedTempTarget: data.result.status.heater_bed?.target || undefined,
			fanSpeedTarget: undefined,
			chamberFanSpeedTarget: undefined,
			currentLayer: data.result.status.display_status?.current_layer || data.result.status.print_stats.current_layer || undefined,
			totalLayers: data.result.status.display_status?.total_layer || data.result.status.print_stats.total_layer || undefined,
		}


	  const ws = new WebSocket(`ws://${printer.host}:7125/websocket?token=${token}`);

	  ws.on('open', () => {
		console.log(`Connected to Creality printer at ${printer.host}`);

		ws.send(JSON.stringify({
		  "method":"printer.objects.subscribe",
		  "jsonrpc":"2.0",
		  "params":{
			"objects":{
				"webhooks":null,
				"configfile":null,
				"mcu":null,
				"mcu nozzle_mcu":null,
				"mcu leveling_mcu":null,
				"mcu rpi":null,
				"virtual_pins":null,
				"gcode_macro xyz_ready":null,
				"gcode_macro _IF_HOME_Z":null,
				"gcode_macro _IF_MOVE_XY":null,
				"gcode_macro _HOME_X":null,
				"gcode_macro _HOME_Y":null,
				"gcode_macro _HOME_Z":null,
				"gcode_macro PRINTER_PARAM":null,
				"gcode_macro AUTOTUNE_SHAPERS":null,
				"gcode_macro LOAD_MATERIAL_CLOSE_FAN2":null,
				"gcode_macro LOAD_MATERIAL_RESTORE_FAN2":null,
				"gcode_macro SET_E_MIN_CURRENT":null,
				"gcode_macro RESTORE_E_CURRENT":null,
				"gcode_macro LOAD_MATERIAL":null,
				"gcode_macro QUIT_MATERIAL":null,
				"gcode_macro Qmode":null,
				"gcode_macro Qmode_exit":null,
				"gcode_macro M204":null,
				"gcode_macro M205":null,
				"gcode_macro M107":null,
				"gcode_macro M900":null,
				"gcode_macro WAIT_TEMP_START":null,
				"gcode_macro WAIT_TEMP_END":null,
				"gcode_macro PRINT_CALIBRATION":null,
				"gcode_macro FIRST_FLOOR_PAUSE_POSITION":null,
				"gcode_macro ACCURATE_G28":null,
				"gcode_macro PRINT_PREPARED":null,
				"gcode_macro PRINT_PREPARE_CLEAR":null,
				"gcode_macro END_PRINT_POINT_WITHOUT_LIFTING":null,
				"gcode_macro END_PRINT_POINT":null,
				"gcode_macro END_PRINT":null,
				"gcode_macro FIRST_FLOOR_PAUSE":null,
				"gcode_macro FIRST_FLOOR_RESUME":null,
				"gcode_macro PAUSE":null,
				"gcode_macro INPUTSHAPER":null,
				"gcode_macro BEDPID":null,
				"gcode_macro TUNOFFINPUTSHAPER":null,
				"gcode_macro CANCEL_PRINT":null,
				"gcode_macro G29":null,
				"gcode_move":null,
				"print_stats":null,
				"fan_feedback":null,
				"custom_macro":null,
				"gcode_macro product_param":null,
				"idle_timeout":null,
				"filament_switch_sensor filament_sensor":null,
				"gcode_macro _UNLOAD_FILAMENT":null,
				"gcode_macro _LOAD_FILAMENT":null,
				"gcode_macro _PURGE_MORE":null,
				"gcode_macro M600":null,
				"gcode_macro RESUME":null,
				"screws_tilt_adjust":null,
				"gcode_macro SCREWS_CALIBRATION":null,
				"save_variables":null,
				"gcode_macro SET_GCODE_OFFSET":null,
				"gcode_macro _KLIPPER_BACKUP":null,
				"gcode_macro _KLIPPER_RESTORE":null,
				"gcode_macro _MOONRAKER_BACKUP":null,
				"gcode_macro _MOONRAKER_RESTORE":null,
				"gcode_macro KLIPPER_BACKUP_CONFIG":null,
				"gcode_macro KLIPPER_RESTORE_CONFIG":null,
				"gcode_macro MOONRAKER_BACKUP_DATABASE":null,
				"gcode_macro MOONRAKER_RESTORE_DATABASE":null,
				"gcode_macro RELOAD_CAMERA":null,
				"gcode_macro BED_LEVELING":null,
				"gcode_macro PID_BED":null,
				"gcode_macro PID_HOTEND":null,
				"gcode_macro WARMUP":null,
				"calibrate_shaper_config":null,
				"gcode_macro INPUT_SHAPER_CALIBRATION":null,
				"gcode_macro TEST_RESONANCES_GRAPHS":null,
				"gcode_macro BELTS_SHAPER_CALIBRATION":null,
				"gcode_macro EXCITATE_AXIS_AT_FREQ":null,
				"heaters":null,
				"temperature_fan chamber_fan":null,
				"temperature_fan soc_fan":null,
				"gcode_macro M141":null,
				"gcode_macro M191":null,
				"gcode_macro M106":null,
				"gcode_macro BEEP":null,
				"output_pin ADAPTIVE_BED_MESH":null,
				"output_pin FULL_BED_MESH":null,
				"output_pin ADAPTIVE_PURGE_LINE":null,
				"gcode_macro _ADAPTIVE_BED_MESH_ON":null,
				"gcode_macro _FULL_BED_MESH_ON":null,
				"gcode_macro _BED_MESH_OFF":null,
				"gcode_macro _ADAPTIVE_PURGE_LINE_ON":null,
				"gcode_macro _ADAPTIVE_PURGE_LINE_OFF":null,
				"gcode_macro KAMP_BED_MESH_SETTINGS":null,
				"gcode_macro KAMP_PURGE_LINE_SETTINGS":null,
				"gcode_macro START_PRINT":null,
				"gcode_macro BED_MESH_CALIBRATE":null,
				"gcode_macro _LINE_PURGE":null,
				"gcode_macro _SMART_PARK":null,
				"gcode_macro DEFINE_OBJECT":null,
				"gcode_macro START_CURRENT_OBJECT":null,
				"gcode_macro END_CURRENT_OBJECT":null,
				"gcode_macro LIST_OBJECTS":null,
				"gcode_macro LIST_EXCLUDED_OBJECTS":null,
				"gcode_macro REMOVE_ALL_EXCLUDED":null,
				"gcode_macro _KAMP_Settings":null,
				"virtual_sdcard":null,
				"temperature_sensor mcu_temp":null,
				"temperature_sensor chamber_temp":null,
				"tmc2209 stepper_x":null,
				"tmc2209 stepper_y":null,
				"tmc2209 stepper_z":null,
				"tmc2209 extruder":null,
				"heater_bed":null,
				"pause_resume":null,
				"filament_switch_sensor filament_sensor_2":null,
				"heater_fan hotend_fan":null,
				"output_pin fan0":null,
				"output_pin fan1":null,
				"output_pin fan2":null,
				"output_pin LED":null,
				"output_pin power":null,
				"probe":null,
				"bed_mesh":null,
				"display_status":null,
				"exclude_object":null,
				"motion_report":null,
				"query_endstops":null,
				"system_stats":null,
				"manual_probe":null,
				"toolhead":null,
				"extruder":null
			}
			}
		}));

		printer.ws = ws;

		resolve(printer);
	  });

	  ws.on('message', (data) => {
		try {
		  const message = JSON.parse(data);

		  if (message.method === 'notify_status_update' && message.params && message.params[0]) {
			const status = message.params[0];

			// Manter o estado atual se já existe, senão criar um novo
			if (!printer.state) {
				printer.state = {
					online: true,
					status: 'UNKNOWN',
					progress: 0,
					file:  undefined,
					timeRemaining:  0,
					timeElapsed: 0,
					hotendTemp:  undefined,
					bedTemp:  undefined,
					fanSpeed:  undefined,
					fanHeatSpeed:  undefined,
					chamberTemp:  undefined,
					filamentUsed:  undefined,
					chamberTempTarget:  undefined,
					hotendTempTarget:  undefined,
					bedTempTarget:  undefined,
					fanSpeedTarget: undefined,
					chamberFanSpeedTarget: undefined,
					currentLayer:  undefined,
					totalLayers:  undefined,
				};
			}

			// Atualizar apenas os campos que vieram na mensagem
			// console.log(JSON.stringify(status, null, 2))
			if (status.print_stats) {
				const printStats = status.print_stats;

				printer.state.status = (printStats.state || printer.state.status).toUpperCase();
				printer.state.file = printStats.filename !== undefined ? printStats.filename : printer.state.file;
				printer.state.timeElapsed = printStats.print_duration ?? printer.state.timeElapsed;
				printer.state.filamentUsed = printStats.filament_used ?? printer.state.filamentUsed;
				printer.state.currentLayer = printStats.current_layer ?? printer.state.currentLayer;
				printer.state.totalLayers = printStats.total_layer ?? printer.state.totalLayers;

				// Calcular progresso e tempo restante se estiver imprimindo
				if (printStats.state === 'PRINTING' && printStats.total_duration && printStats.print_duration) {
					// Só calcular se não foi atualizado pelo virtual_sdcard
					if (!status.virtual_sdcard || status.virtual_sdcard.progress === undefined) {
						printer.state.progress = (printStats.print_duration / printStats.total_duration * 100);
					}
					printer.state.timeRemaining = Math.round((printStats.total_duration - printStats.print_duration) / 60);
				} else if (printStats.state !== 'PRINTING') {
					// Quando não está imprimindo, manter o último valor de progresso e tempo restante
					// Não resetar para undefined/0 desnecessariamente
				}
			}

			// Atualizar temperaturas
			if (status.extruder) {
				printer.state.hotendTemp = status.extruder.temperature !== undefined ? status.extruder.temperature : printer.state.hotendTemp;
				printer.state.hotendTempTarget = status.extruder.target !== undefined ? status.extruder.target : printer.state.hotendTempTarget;
			}

			if (status.heater_bed) {
				printer.state.bedTemp = status.heater_bed.temperature !== undefined ? status.heater_bed.temperature : printer.state.bedTemp;
				printer.state.bedTempTarget = status.heater_bed.target !== undefined ? status.heater_bed.target : printer.state.bedTempTarget;
			}

			// Atualizar ventiladores - K1 usa output_pin para fans
			if (status.output_pin) {
				// Fan0 geralmente é o fan de resfriamento de peças
				if (status.output_pin.fan0 && status.output_pin.fan0.value !== undefined) {
					printer.state.fanSpeed = status.output_pin.fan0.value;
				}
				// Fan1 pode ser ventilador auxiliar/hotend
				if (status.output_pin.fan1 && status.output_pin.fan1.value !== undefined) {
					printer.state.fanHeatSpeed = status.output_pin.fan1.value;
				}
			}

			// Atualizar progresso via virtual_sdcard
			if (status.virtual_sdcard) {
				// virtual_sdcard.progress vem em decimal (0-1), converter para porcentagem
				if (status.virtual_sdcard.progress !== undefined) {
					printer.state.progress = status.virtual_sdcard.progress * 100;
				}
			}

			// Atualizar informações de camadas via display_status
			if (status.display_status) {
				printer.state.currentLayer = status.display_status.current_layer !== undefined ?
					status.display_status.current_layer : printer.state.currentLayer;
				printer.state.totalLayers = status.display_status.total_layer !== undefined ?
					status.display_status.total_layer : printer.state.totalLayers;
			}

			// Atualizar temperatura da câmara se disponível
			if (status.temperature_sensor && status.temperature_sensor.chamber_temp) {
				printer.state.chamberTemp = status.temperature_sensor.chamber_temp.temperature !== undefined ?
					status.temperature_sensor.chamber_temp.temperature : printer.state.chamberTemp;
				printer.state.chamberTempTarget = status.temperature_sensor.chamber_temp.target !== undefined ?
					status.temperature_sensor.chamber_temp.target : printer.state.chamberTempTarget;
			}

			// Atualizar temperature_fan se disponível (chamber_fan, etc.)
			if (status.temperature_fan) {
				// K1 pode ter chamber_fan como temperature_fan
				if (status.temperature_fan.chamber_fan) {
					// Podemos mapear para chamberFanSpeedTarget se necessário no futuro
				}
			}
		  }

		} catch (error) {
		  console.error('Error parsing message:', error);
		}
	  });

	  ws.on('error', (error) => {
		console.error(`WebSocket error for ${printer.name}:`, error);
		reject(error);
	  });

	  ws.on('close', () => {
		console.log(`Disconnected from ${printer.name}`);
		// Reconectar após um tempo
		setTimeout(() => connectToCrealityPrinter(printer), 5000);
	  });
	});
}

async function requestToken() {
	try {
		const {data} = await remoteApi('GET', 'settings', {$limit:1, name: 'remotePrinterSystemToken', type: 'system'})
		if (!data[0].value) throw new Error('Not possible to get token')
		return data[0].value
	} catch (error) {
		console.log('--- ERRO ----')
		console.log('Erro ao buscar token')
		console.error(error)
		console.log('---')
	}
}

async function requestPort() {
	try {
		const {data} = await remoteApi('GET', 'settings', {$limit:1, name: 'remotePrinterSystemPort', type: 'system'})
		if (!data[0].value) throw new Error('Not possible to get PORT')
		return data[0].value
	} catch (error) {
		console.log('--- ERRO ----')
		console.log('Erro ao buscar porta')
		console.error(error)
		console.log('---')
	}
}

async function requestSlicerIp() {
	try {
		const {data} = await remoteApi('GET', 'settings', {$limit:1, name: 'remotePrinterSystemSlicerUrl', type: 'system'})
		if (!data[0].value) throw new Error('Not possible to get Slicer IP')
		return data[0].value
	} catch (error) {
		console.log('--- ERRO ----')
		console.log('Erro ao buscar Slicer IP')
		console.error(error)
		console.log('---')
	}
}


async function remoteApi(method, service, params, data) {
	if (!remoteToken) {
		const {
			data: resAuth
		} = await axios.post(`${host}/authentication`, {
			strategy: 'local',
			email: user,
			password
		})
		remoteToken = resAuth.accessToken
	}

	return axios({
		method,
		params,
		url: `${host}/${service}`,
		data,
		headers: {
			Authorization: `Bearer ${remoteToken}`
		}
	}).then(e => e.data)
}

async function requestPrintersData() {
	try {
		const {data} = await remoteApi('GET', 'printers', {$limit: 50})
		return data
	} catch (error) {
		console.log('--- ERRO ----')
		console.log('Erro ao buscar info de impressoras')
		console.error(error)
		console.log('---')
	}
}

async function requestConfiguration() {
	return {
		printers: await requestPrintersData(),
		token: await requestToken(),
		port: await requestPort(),
		slicerUrl: await requestSlicerIp()
	}
}

async function startApi({token, port}) {
	const app = express()
	app.use(express.json())
	app.use(express.urlencoded({ extended: true }))

	app.use((req, res, next) => {
		if (req.query.token !== token) {
			return res.status(401).send('Unauthorized')
		}

		next()
	})

	// add route called printers
	app.get('/printers', (req, res) => {
		res.send(printers)
	})

	app.post('/printers/execute', (req, res) => {
		const {
			host,
		} = req.query
		if (!host) return res.status(400).send('Bad request')
		const printer = printers.find(printer => printer.host === host)
		if (!printer) return res.status(400).send('Bad request')

		const {
			command,
			parameters
		} = req.body
		if (!command) return res.status(400).send('Bad request')

		console.log(`>> sending command: ${command} to ${printer.name}`);
		console.log('>> parameters:', parameters)

		if (isBambuPrinter(printer.type)) {
			// Com a nova biblioteca, enviamos comandos usando sendCommand
			try {
				const commandData = {
					[command]: {
						sequence_id: String(Date.now()),
						command: command,
						...parameters
					}
				};
				printer.connection?.sendCommand(commandData);
				return res.send('ok');
			} catch (error) {
				console.error('Error sending command:', error);
				return res.status(500).send('Error sending command');
			}
		}

		if (printer.type === 'k1' || printer.type === 'k2') {
			printer.ws?.send(JSON.stringify({
				"method": command,
				"params": parameters,
				"jsonrpc": "2.0",
				"id": Date.now()
			}))
			return res.send('ok')
		}

		res.send('ok')
	})

	app.get('/printers/status', (req, res) => {
		const {
			host
		} = req.query
		if (!host) return res.status(400).send('Bad request')
		const printer = printers.find(printer => printer.host === host)
		if (!printer) return res.status(400).send('Bad request')

		const data = {
			type: printer.type,
			model: printer.model,
			name: printer.name,
			host: printer.host,
			serial: printer.serial,
			accessCode: printer.accessCode,
			state: printer.state
		}

		delete data.ws
		delete data.connection

		res.send(data)
	})

	app.get('/printers/camera', async (req, res) => {
		const {
			host
		} = req.query
		if (!host) return res.status(400).send('Bad request')
		const printer = printers.find(printer => printer.host === host)
		if (!printer) return res.status(400).send('Bad request')

		console.log(`> Camera request for printer: ${printer.name} (${printer.type}) at ${host}`)

		res.setHeader('Content-Type', 'image/jpeg');
		res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
		res.setHeader('Pragma', 'no-cache');
		res.setHeader('Expires', '0');
		res.setHeader('Access-Control-Allow-Origin', '*');
		res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
		res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
		res.setHeader('Access-Control-Allow-Credentials', 'true');

		try {
			if (printer.type === 'k1') {
				// K1 printer camera via HTTP (MJPEG)
				const url = `http://${host}:8080/?action=snapshot&timestamp=${Date.now()}`;
				const proxy = http.get(url, (proxyRes) => {
					proxyRes.pipe(res);
				});

				req.on('close', () => {
					console.log('Client disconnected');
					proxy.destroy();
				});
			} else if (printer.type === 'k2') {
				// K2 printer camera - retornar snapshot do cache (atualizado via go2rtc a cada 1s)
				const cachedSnapshot = k2SnapshotCache.get(printer.host);

				if (!cachedSnapshot) {
					// Sem snapshot em memria ainda: comportamento "sem cmera", igual outras impressoras sem suporte
					return res.status(404).send('No snapshot available for this printer');
				}

				const snapshotAge = Date.now() - cachedSnapshot.timestamp;

				// Se o snapshot for mais velho que 10 segundos, considerar como indisponível
				if (snapshotAge > MAX_SNAPSHOT_AGE_MS) {
					console.log(`> K2 snapshot too old for ${printer.name}: ${Math.round(snapshotAge/1000)}s (max: ${MAX_SNAPSHOT_AGE_MS/1000}s)`);
					return res.status(404).send('Snapshot too old - camera may be offline');
				}

				res.setHeader('X-Snapshot-Age-Ms', snapshotAge);
				res.setHeader('X-Snapshot-Age-Seconds', Math.round(snapshotAge / 1000));
				res.setHeader('X-Snapshot-Timestamp', cachedSnapshot.timestamp);
				res.setHeader('X-Printer-Name', cachedSnapshot.printerName);

				console.log(`> Returning cached K2 snapshot for ${printer.name}, age: ${Math.round(snapshotAge/1000)}s`);
				res.send(cachedSnapshot.data);
			} else if (isBambuPrinter(printer.type)) {
				// Bambu printer camera - retornar snapshot do cache
				const cachedSnapshot = bambuSnapshotCache.get(printer.host);

				if (!cachedSnapshot) {
					return res.status(404).send('No snapshot available for this printer');
				}

				const snapshotAge = Date.now() - cachedSnapshot.timestamp;

				// Se o snapshot for mais velho que 10 segundos, considerar como indisponível
				if (snapshotAge > MAX_SNAPSHOT_AGE_MS) {
					console.log(`> Bambu snapshot too old for ${printer.name}: ${Math.round(snapshotAge/1000)}s (max: ${MAX_SNAPSHOT_AGE_MS/1000}s)`);
					return res.status(404).send('Snapshot too old - camera may be offline');
				}

				// Adicionar header com a idade do snapshot
				res.setHeader('X-Snapshot-Age-Ms', snapshotAge);
				res.setHeader('X-Snapshot-Age-Seconds', Math.round(snapshotAge / 1000));
				res.setHeader('X-Snapshot-Timestamp', cachedSnapshot.timestamp);
				res.setHeader('X-Printer-Name', cachedSnapshot.printerName);

				console.log(`> Returning cached snapshot for ${printer.name}, age: ${Math.round(snapshotAge/1000)}s`);
				res.send(cachedSnapshot.data);
			} else {
				return res.status(400).send('Camera not supported for this printer type');
			}
		} catch (error) {
			console.error('Error capturing camera image:', error);
			return res.status(500).send('Error capturing camera image');
		}
	})

	app.post('/slice/:mediaId', async (req, res) => {
		const {
			mediaId
		} = req.params;

		const {
			printer,
			filament
		} = req.body || {};

		if (!slicerUrl) {
			return res.status(500).send('Slicer URL not loaded');
		}
		console.log(`> slicing mediaId: ${mediaId}`);

		const a = await remoteApi('GET', `medias/${mediaId}`)

		if (!a?.name.includes('.stl') && !a.name.includes('.3mf')) {
			return res.status(400).send('Invalid media type');
		}

		// download the media file
		const mediaUrl = `${host}/medias/consume/${mediaId}`

		// save download to the temp folder
		console.log('> downloading media from:', mediaUrl)

		try {
			// Create temporary file path
			const tempDir = os.tmpdir();
			const tempFileName = `${mediaId}_${Date.now()}_${a.name}`;
			const tempFilePath = path.join(tempDir, tempFileName);


			// Download file in chunks
			const response = await axios({
				method: 'GET',
				url: mediaUrl,
				responseType: 'stream',
				headers: {
					Authorization: `Bearer ${remoteToken}`
				}
			});

			// Create write stream
			const writer = fs.createWriteStream(tempFilePath);

			// Pipe the response to the file
			response.data.pipe(writer);

			// Wait for download to complete
			await new Promise((resolve, reject) => {
				writer.on('finish', resolve);
				writer.on('error', reject);
			});

			console.log('> media downloaded to:', tempFilePath);
			console.log('> media data:', a);

			const dataSlice = JSON.stringify({
				printer,
				filament
			})

			console.log('> data slice:', dataSlice)
			const formSlice = new FormData();
			formSlice.append('file', fs.createReadStream(tempFilePath));
			formSlice.append('data', dataSlice);

			console.log('> sending file to slicer:', slicerUrl)

			const sliceResponse = await axios.post(`${slicerUrl}/slice`, formSlice, {
				headers: {
					...formSlice.getHeaders(),

				}
			});

			res.json(sliceResponse.data);

			// delete the downlaoded file
			fs.unlink(tempFilePath, (err) => {
				if (err) {
					console.error('Error deleting temporary file:', err);
				} else {
					console.log('Temporary file deleted:', tempFilePath);
				}
			});

		} catch (error) {
			console.error('Error downloading media:', error);
			res.status(500).send('Error downloading media file');
		}
	});

	app.get('/print/gcode/:mediaId/:printerHost', async (req, res) => {
		const {
			mediaId,
			printerHost
		} = req.params;



		const printer = printers.find(p => p.host === printerHost);
		if (!printer) {
			return res.status(400).send('Printer not found');
		}
		console.log(`> printing mediaId: ${mediaId} on ${host}`);

		const a = await remoteApi('GET', `medias/${mediaId}`)
		console.log(JSON.stringify(a, null, 2));

		if (!a?.name.includes('.gcode') && !a.originalname.includes('.gcode')) {
			return res.status(400).send('Invalid media type');
		}

		// download the media file
		const mediaUrl = `${host}/medias/consume/${mediaId}`

		// save download to the temp folder
		console.log('> downloading media from:', mediaUrl)
		// Create temporary file path
		const tempDir = os.tmpdir();
		const tempFileName = `${mediaId}_${Date.now()}_${a.name}`;
		const tempFilePath = path.join(tempDir, tempFileName);

		try {

			// Download file in chunks
			const response = await axios({
				method: 'GET',
				url: mediaUrl,
				responseType: 'stream',
				headers: {
					Authorization: `Bearer ${remoteToken}`
				}
			});

			// Create write stream
			const writer = fs.createWriteStream(tempFilePath);

			// Pipe the response to the file
			response.data.pipe(writer);

			// Wait for download to complete
			await new Promise((resolve, reject) => {
				writer.on('finish', resolve);
				writer.on('error', reject);
			});

			console.log('> media downloaded to:', tempFilePath);
			console.log('> media data:', a);

			// send the file to the printer
			if (printer.type === 'k1' || printer.type === 'k2') {
				const fileBuffer = fs.readFileSync(tempFilePath);
				const formData = new FormData();

				formData.append('file', fileBuffer, {
					filename: a.name
				});

				const url = `http://${printer.host}:7125/access/oneshot_token`
				const token = await axios.get(url).then(e => e.data.result)
				console.log('Enviando GCODE:' + a.name)
				const uploadRes = await axios.post(
					`http://${printer.host}:7125/server/files/upload`,
					formData,
					{
						headers: {
							...formData.getHeaders(),
						},
						params: { token }
					}
				);
				console.log(`> G-code content sent to printer ${printer.name}`);
				console.log('> Response from printer:', uploadRes.data);
				const message = {
					jsonrpc: "2.0",
					method: "printer.print.start",
					params: {
						filename: a.name
					},
					id: 1
				};

				printer.ws.send(JSON.stringify(message));

				fs.unlink(tempFilePath, (err) => {
					if (err) {
						console.error('Error deleting temporary file:', err);
					} else {
						console.log('Temporary file deleted:', tempFilePath);
					}
				});
				return res.status(200).send({success: true, message: 'print start requested', data: uploadRes.data});
			} else {
				if (!tempFilePath.endsWith('.3mf')) {
					fs.unlink(tempFilePath, (err) => {
						if (err) {
							console.error('Error deleting temporary file:', err);
						} else {
							console.log('Temporary file deleted:', tempFilePath);
						}
					});
					return res.status(400).send('Invalid media type, only 3mf files are supported for printing');
				}

				const connection = new BambuPrinter(printer.host, printer.serial, printer.accessCode);
				await connection.connect();

				return connection?.manipulateFiles(async (context) => {
					try {
						await context.sendFile(tempFilePath, 'PROXIMO.3mf')
						console.log(`Arquivo .3mf enviado com sucesso: ${tempFilePath}`);
						res.status(200).send({success: true, message: 'print file sent'});

					} catch (error) {
						console.error('Error starting print:', error);
						res.status(500).send('Error starting print');
					}

					fs.unlink(tempFilePath, (err) => {
						if (err) {
							console.error('Error deleting temporary file:', err);
						} else {
							console.log('Temporary file deleted:', tempFilePath);
						}
					});
					await connection?.disconnect();
					return
				})


				// TODO: Implementar upload e impressão de arquivos 3MF com a nova biblioteca Bambu
				// A biblioteca personalizada ainda não implementa upload de arquivos
				// console.log('Upload de arquivos 3MF para impressoras Bambu ainda não implementado na nova biblioteca');

				// fs.unlink(tempFilePath, (err) => {
				// 	if (err) {
				// 		console.error('Error deleting temporary file:', err);
				// 	} else {
				// 		console.log('Temporary file deleted:', tempFilePath);
				// 	}
				// });

				// return res.status(501).send('Upload de arquivos 3MF para impressoras Bambu ainda não implementado');

				/*
				// Código antigo da biblioteca bambu-js
				printer.connection?.manipulateFiles(async (context) => {
					try {
						await context.sendFile(tempFilePath, 'PROXIMO.3mf')

						// Nao consegui fazer a impressao acontecer automaticamente, mas o upload acontece.

						printer.connection?.printProjectFile(
							'PROXIMO.3mf',
							"plate_1.gcode",
							`${Date.now()}`,
							null,
							{
								flowCalibration: false,
								timelaspe: false,
								bedLeveling: true,
							},
						)
						res.status(200).send({success: true, message: 'print file sent'});
					} catch (error) {
						console.error('Error starting print:', error);
						res.status(500).send('Error starting print');
					}

					fs.unlink(tempFilePath, (err) => {
						if (err) {
							console.error('Error deleting temporary file:', err);
						} else {
							console.log('Temporary file deleted:', tempFilePath);
						}
					});
				})
				*/
			}

		}catch (error) {
			console.error('Error downloading media:', error);
			return res.status(500).send('Error downloading media file');
		}

	})

	app.get('/slice/gcode/:name', async (req, res) => {
		const {
			name
		} = req.params;
		if (!slicerUrl) {
			return res.status(500).send('Slicer URL not loaded');
		}
		console.log(`> requesting gcode for: ${name}`);
		try {
			const url = `${slicerUrl}/gcode/${name}`;
			// proxy the download of the gcode file
			const response = await axios.get(url, {
				responseType: 'stream'
			});

			// log the request
			console.log(`> proxying gcode request to: ${url}`);
			console.log(response.headers);
			res.setHeader('Content-Type', 'application/octet-stream');
			res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
			res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
			res.setHeader('Pragma', 'no-cache');
			res.setHeader('Expires', '0');
			res.setHeader('Access-Control-Allow-Origin', '*');
			res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
			res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
			res.setHeader('Access-Control-Allow-Credentials', 'true');

			response.data.pipe(res);
		} catch (error) {
			console.error('Error requesting gcode:', error);
			res.status(500).send('Error requesting gcode file');
		}
	});

	app.listen(port, () => {
		console.log('> API started on port:', port)
	})
}


async function main() {
	try {
		console.log('---- STARTING ----')

		// Inicializa go2rtc em modo gerenciado, se configurado
		await initGo2rtcIfManaged();

		console.log('> requesting configuration...')
		const config = await requestConfiguration()
		printers = config.printers

		const {
			token,
			port,
			slicerUrl: slicerUrlRes
		} = config

		slicerUrl = slicerUrlRes || 'http://localhost:3000'


		console.log('> configuration received: ', token)
		console.log('> starting api')
		await startApi({token, port})

		console.log('> connecting to printers...')

		for (const printer of printers) {
			if (printer.type === 'k1' || printer.type === 'k2') {
				connectToCrealityPrinter(printer).catch(e => null)
			}

			if (isBambuPrinter(printer.type)) {
				connectToBambuPrinter(printer).catch(e => null)
			}
		}

		console.log('> starting job to update remote printers...')
		setInterval(updateRemotePrinters, 3000)

		console.log('> aplication ready.')
	} catch (error) {
		console.log('====')
		console.log('====')
		console.log('critical failure')
		console.log(error)
		console.log('====')
		console.log('====')
	}
}

main()

// catch unhandled errors
process.on('uncaughtException', (error) => {
	console.error('Unhandled Exception:', error);
});

process.on('unhandledRejection', (reason, promise) => {
	console.error('Unhandled Rejection at:', promise, 'reason:', reason);
});

