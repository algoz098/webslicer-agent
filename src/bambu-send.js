import fs from 'fs';
import path from 'path';
import { BambuPrinter } from 'bambu-js';

const printerName = process.argv[2];
if (!printerName) {
    console.error('Por favor, forneça o nome da impressora como argumento.');
    process.exit(1);
}

// receber argumento de arquivo vinha linha de comando
const filePath = process.argv[3];
console.log(`Arquivo .3mf: ${filePath}`);
if (!filePath) {
	console.error('Por favor, forneça o caminho do arquivo .3mf como argumento.');
	process.exit(1);
}

// Verifica se o arquivo existe e se tem a extensão correta
if (path.extname(filePath).toLowerCase() !== '.3mf') {
	console.error('O arquivo não possui extensão .3mf.');
	process.exit(1);
}

fs.access(filePath, fs.constants.F_OK, (err) => {
	if (err) {
		console.error('Arquivo .3mf não encontrado.');
		process.exit(1);
	} else {
		console.log('Arquivo .3mf encontrado com sucesso.');
		// Aqui você pode adicionar o código para modificar o arquivo
	}
});

const data1 = {
  "type": "bambu",
  "model": "a1 mini",
  "name": "a1 mini",
  "host": "192.168.0.103",
  "serial": "0309DA3B2101076",
  "accessCode": "48660314",
  "state": {
    "timestamp": 1752608892423,
    "nozzle": {
      "temperature": 27.21875,
      "targetTemperature": 0,
      "diameter": 0.4,
      "type": "stainless_steel"
    },
    "bed": {
      "temperature": 26.65625,
      "targetTemperature": 0
    },
    "camera": {
      "record": false,
      "timelapse": false,
      "resolution": "1080p"
    },
    "chamber": {
      "temperature": 5
    },
    "controller": {
      "printName": "",
      "printStage": "IDLE",
      "printSubStage": 0,
      "printLineNumber": 0,
      "printPercent": 100,
      "printTimeRemaining": 0
    },
    "lights": [
      {
        "node": "chamber_light",
        "mode": "off"
      }
    ],
    "errors": []
  },
}

const data2 = {
  "type": "bambu",
  "model": "a1",
  "name": "a1",
  "host": "192.168.0.173",
  "serial": "03919c452400861",
  "accessCode": "14608917"
}
let printer = {};

const data = printerName === 'a1 mini' ? data1 : data2;
console.log(`Connecting to Bambu printer: ${data.name} at ${data.host}`);
const connection = new BambuPrinter(data.host, data.serial, data.accessCode);
connection.on('update', (e) => {
	printer.state = e
	// console.log(`> Bambu printer ${printer.name} state updated:`);

	// console.log(JSON.stringify(e, null, 2));
	// console.log('-----')

	if (!printer.meta) printer.meta = {}
	

	if (e?.controller?.printStage) {
		printer.meta.status = e?.controller?.printStage === 'PRINTING' ? 'printing' : 'idle';
	}

	if (e?.controller?.printName) {
		printer.meta.filename = e?.controller?.printName;
	}
})
connection.on('error', (error) => {
	console.error(`Error Bambu printer at ${data.host}:`, error);
})
await connection.connect();
console.log(`Connected to Bambu printer at ${data.host}`);
printer.connection = connection;


printer.connection?.manipulateFiles(async (context) => {
	try {
		await context.sendFile(filePath, 'PROXIMO.3mf', (e) => {
      console.log('Progress callback', e)
    })
    console.log(`Arquivo .3mf enviado com sucesso: ${filePath}`);
	
	} catch (error) {
		console.error('Error starting print:', error);
	}
    process.exit(0);
    return
})