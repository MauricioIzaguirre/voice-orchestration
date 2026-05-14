'use strict';

import * as net from 'net';
import { config } from '../../config';

export interface SendSmsArgs {
  to: string;
  message: string;
}

/**
 * Sends an outbound SMS via Asterisk AMI MessageSend action.
 *
 * AMI protocol is plain text over TCP. We connect, authenticate,
 * send one action, read the response, then disconnect.
 *
 * Security note: AMI credentials are not logged. The connection is
 * made to the local network only (192.168.1.10).
 */
export async function sendSms(args: SendSmsArgs): Promise<string> {
  const { to, message } = args;

  // Validate phone number
  if (!/^\+?[\d]{7,15}$/.test(to.replace(/[-()\s]/g, ''))) {
    return `Invalid phone number: "${to}". SMS not sent.`;
  }

  // Truncate to 160 chars (one SMS segment)
  const body = message.slice(0, 160);

  return new Promise<string>((resolve) => {
    const socket = net.createConnection(
      { host: config.ASTERISK_AMI_HOST, port: config.ASTERISK_AMI_PORT },
      () => {
        // AMI session lines are \r\n terminated
        const login =
          `Action: Login\r\n` +
          `Username: ${config.ASTERISK_AMI_USER}\r\n` +
          `Secret: ${config.ASTERISK_AMI_PASS}\r\n` +
          `ActionID: login-1\r\n\r\n`;
        socket.write(login);
      }
    );

    let buffer = '';
    let loginOk = false;
    let smsSent = false;

    const timeout = setTimeout(() => {
      socket.destroy();
      resolve('SMS send timed out. Please try again.');
    }, 10000);

    socket.on('data', (data: Buffer) => {
      buffer += data.toString('utf8');

      // Each AMI response block ends with \r\n\r\n
      if (!loginOk && buffer.includes('Response: Success') && buffer.includes('ActionID: login-1')) {
        loginOk = true;
        buffer = '';

        const send =
          `Action: MessageSend\r\n` +
          `To: pjsip:${to}@gsm-gateway\r\n` +
          `From: pjsip:agent@${config.ASTERISK_AMI_HOST}\r\n` +
          `Body: ${body}\r\n` +
          `ActionID: sms-1\r\n\r\n`;
        socket.write(send);
      }

      if (loginOk && !smsSent && buffer.includes('ActionID: sms-1')) {
        smsSent = true;
        clearTimeout(timeout);
        socket.end();

        if (buffer.includes('Response: Success')) {
          resolve(`SMS sent to ${to}.`);
        } else {
          const reasonMatch = buffer.match(/Message: (.+)\r\n/);
          const reason = reasonMatch ? reasonMatch[1] : 'unknown error';
          resolve(`Failed to send SMS to ${to}: ${reason}`);
        }
      }
    });

    socket.on('error', (err: Error) => {
      clearTimeout(timeout);
      resolve(`SMS system error: ${err.message}`);
    });

    socket.on('close', () => {
      clearTimeout(timeout);
      if (!smsSent) {
        resolve('SMS connection closed before confirmation received.');
      }
    });
  });
}
