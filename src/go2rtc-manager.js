import { spawn } from 'child_process'
import axios from 'axios'
import fs from 'fs'

/**
 * Gerencia a execucao do binario go2rtc em modo "managed".
 * Nao baixa nem instala o binario; apenas executa o caminho configurado.
 *
 * Modo de uso em desenvolvimento, por exemplo:
 *  - GO2RTC_MODE=managed
 *  - GO2RTC_BINARY_PATH=/caminho/para/go2rtc (ou "go2rtc" se estiver no PATH)
 *  - (opcional) GO2RTC_ARGS="-config /path/go2rtc.yaml"
 *  - (opcional) GO2RTC_BASE_URL override se nao for http://127.0.0.1:1984
 */
let go2rtcProcess = null
let go2rtcDockerContainerId = null
let shutdownHooksRegistered = false

export async function initGo2rtcIfManaged() {
	// Por padrao, rodamos em modo 'managed' para que o Node controle o go2rtc.
	const mode = process.env.GO2RTC_MODE || 'managed'

	if (mode !== 'managed') {
		return
	}

	if (go2rtcProcess || go2rtcDockerContainerId) {
		return
	}

	const baseUrl = process.env.GO2RTC_BASE_URL || 'http://127.0.0.1:1984'
	process.env.GO2RTC_BASE_URL = baseUrl

	const inDocker = isRunningInDocker()

	if (inDocker) {
		// Dentro de um container Docker, evitamos Docker-in-Docker.
		// Aqui o contrato e: a imagem ja inclui o binario go2rtc e o ffmpeg.
		try {
			await startLocalGo2rtc(baseUrl)
			registerShutdownHooks()
			return
		} catch (error) {
			console.error('> Failed to start local go2rtc binary inside container:', error)
		}
	} else {
		// Fora de container, podemos usar Docker para subir a imagem master
		// (com suporte oficial a K2) e, se falhar, tentar binario local.
		try {
			await startDockerGo2rtc(baseUrl)
			registerShutdownHooks()
			return
		} catch (error) {
			console.error('> Failed to start go2rtc via Docker:', error)
		}

		try {
			await startLocalGo2rtc(baseUrl)
			registerShutdownHooks()
			return
		} catch (error) {
			console.error('> Failed to start local go2rtc binary:', error)
		}
	}

	// Se ainda assim falhar, nao iniciamos o servidor
	throw new Error('Nao foi possivel iniciar go2rtc nem localmente nem via Docker. Abortando servidor.')
}

function isRunningInDocker() {
	try {
		if (fs.existsSync('/.dockerenv')) return true
		const cgroup = fs.readFileSync('/proc/1/cgroup', 'utf8')
		return cgroup.includes('docker') || cgroup.includes('kubepods')
	} catch {
		return false
	}
}

async function startLocalGo2rtc(baseUrl) {
	const binaryPath = process.env.GO2RTC_BINARY_PATH || 'go2rtc'
	const args = process.env.GO2RTC_ARGS ? process.env.GO2RTC_ARGS.split(' ') : []

	console.log(`> Starting go2rtc local binary: ${binaryPath} ${args.join(' ')}`)

	return new Promise((resolve, reject) => {
		let finished = false

		go2rtcProcess = spawn(binaryPath, args, {
			stdio: 'inherit',
		})

		go2rtcProcess.on('error', (error) => {
			if (finished) return
			finished = true
			console.error('> Failed to spawn local go2rtc process:', error)
			go2rtcProcess = null
			reject(error)
		})

		waitForGo2rtcReady(baseUrl)
			.then(() => {
				if (finished) return
				finished = true
				console.log(`> go2rtc (local) is ready at ${baseUrl}`)
				resolve()
			})
			.catch((error) => {
				if (finished) return
				finished = true
				console.error('> go2rtc (local) did not become ready:', error.message)
				if (go2rtcProcess) {
					go2rtcProcess.kill('SIGTERM')
					go2rtcProcess = null
				}
				reject(error)
			})
	})
}

async function startDockerGo2rtc(baseUrl) {
	// Usar por padrao a imagem dev/master, que inclui suporte oficial ao formato Creality K2 (#format=creality)
	const dockerImage = process.env.GO2RTC_DOCKER_IMAGE || 'alexxit/go2rtc:master'
	const dockerName = process.env.GO2RTC_DOCKER_NAME || 'go2rtc_printer_client'

	console.log(`> Starting go2rtc via Docker: image=${dockerImage}`)

	return new Promise((resolve, reject) => {
		const args = ['run', '-d', '--rm', '-p', '1984:1984', '-p', '8554:8554', '--name', dockerName, dockerImage]
		const docker = spawn('docker', args, {
			stdio: ['ignore', 'pipe', 'inherit'],
		})

		let stdout = ''
		let finished = false

		docker.stdout.on('data', (data) => {
			stdout += data.toString()
		})

		docker.on('error', (error) => {
			if (finished) return
			finished = true
			reject(error)
		})

		docker.on('exit', async (code) => {
			if (finished) return
			finished = true

			if (code !== 0) {
				return reject(new Error(`docker run exited with code ${code}`))
			}

			const containerId = stdout.trim()
			if (!containerId) {
				return reject(new Error('docker run did not return a container id'))
			}

			go2rtcDockerContainerId = containerId

			try {
				await waitForGo2rtcReady(baseUrl)
				console.log(`> go2rtc (docker) is ready at ${baseUrl}`)
				resolve()
			} catch (error) {
				console.error('> go2rtc (docker) did not become ready:', error.message)
				await stopDockerContainer(containerId)
				go2rtcDockerContainerId = null
				reject(error)
			}
		})
	})
}

function registerShutdownHooks() {
	if (shutdownHooksRegistered) return
	shutdownHooksRegistered = true

	const stop = async () => {
		if (go2rtcProcess) {
			console.log('> Stopping managed go2rtc process (local)')
			go2rtcProcess.kill('SIGTERM')
			go2rtcProcess = null
		}

		if (go2rtcDockerContainerId) {
			console.log('> Stopping managed go2rtc docker container', go2rtcDockerContainerId)
			await stopDockerContainer(go2rtcDockerContainerId)
			go2rtcDockerContainerId = null
		}
	}

	// Apenas registrar no evento 'exit' para nao conflitar com handlers em index.js
	// Os sinais SIGINT e SIGTERM sao tratados em index.js que chama process.exit()
	process.on('exit', () => {
		stop().catch(() => {})
	})
}

async function waitForGo2rtcReady(baseUrl, timeoutMs = 10000) {
	const start = Date.now()
	const endpoint = `${baseUrl.replace(/\/$/, '')}/api/streams`
	const maxAttempts = Math.ceil(timeoutMs / 500) + 1
	let attempts = 0

	while (attempts < maxAttempts) {
		attempts++
		try {
			await axios.get(endpoint, { timeout: 2000 })
			return
		} catch (error) {
			if (Date.now() - start > timeoutMs) {
				throw new Error(`go2rtc did not become ready at ${endpoint} within ${timeoutMs}ms after ${attempts} attempts`)
			}
			await delay(500)
		}
	}

	throw new Error(`go2rtc did not become ready at ${endpoint} after ${maxAttempts} attempts`)
}

function delay(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms))
}

function stopDockerContainer(containerId) {
	return new Promise((resolve) => {
		const docker = spawn('docker', ['stop', containerId], {
			stdio: 'inherit',
		})
		docker.on('exit', () => resolve())
		docker.on('error', () => resolve())
	})
}

/**
 * Registra um stream no go2rtc via API
 * @param {string} streamName - Nome do stream (ex: "k2_192_168_0_185")
 * @param {string} streamSource - Source do stream (ex: "webrtc:http://192.168.0.185:8000/call/webrtc_local#format=creality")
 * @returns {Promise<boolean>} True se registrado com sucesso
 */
export async function registerGo2rtcStream(streamName, streamSource) {
	const baseUrl = process.env.GO2RTC_BASE_URL || 'http://127.0.0.1:1984'
	const streamsUrl = `${baseUrl.replace(/\/$/, '')}/api/streams`

	try {
		// Verificar se o stream já existe
		const existingStreams = await axios.get(streamsUrl, { timeout: 2000 })
		if (existingStreams.data && existingStreams.data[streamName]) {
			console.log(`> Stream ${streamName} já registrado no go2rtc`)
			return true
		}

		// Registrar novo stream via POST com query parameters
		// API correta: POST /api/streams?dst={streamName}&src={streamSource}
		const registerUrl = `${streamsUrl}?dst=${encodeURIComponent(streamName)}&src=${encodeURIComponent(streamSource)}`

		console.log(`> Registrando stream via POST: ${registerUrl}`)

		const response = await axios.post(registerUrl, null, {
			timeout: 10000,
		})

		console.log(`> Stream ${streamName} registrado no go2rtc com sucesso`)
		console.log(`> Response status: ${response.status}`)
		return true
	} catch (error) {
		console.error(`> Erro ao registrar stream ${streamName} no go2rtc:`)
		console.error(`  - Message: ${error.message}`)
		if (error.response) {
			console.error(`  - Status: ${error.response.status}`)
			console.error(`  - Data:`, error.response.data)
		}
		return false
	}
}

/**
 * Remove um stream do go2rtc via API
 * @param {string} streamName - Nome do stream a remover
 * @returns {Promise<boolean>} True se removido com sucesso
 */
export async function unregisterGo2rtcStream(streamName) {
	const baseUrl = process.env.GO2RTC_BASE_URL || 'http://127.0.0.1:1984'
	const url = `${baseUrl.replace(/\/$/, '')}/api/streams?dst=${encodeURIComponent(streamName)}`

	try {
		// DELETE para remover stream
		await axios.delete(url, {
			timeout: 5000,
		})

		console.log(`> Stream ${streamName} removido do go2rtc`)
		return true
	} catch (error) {
		console.error(`> Erro ao remover stream ${streamName} do go2rtc:`, error.message)
		return false
	}
}

