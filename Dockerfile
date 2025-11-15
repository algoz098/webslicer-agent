# Use Node.js as the base image
FROM node:22-alpine

# Create app directory
WORKDIR /app

# Copy package.json and package-lock.json
COPY package*.json ./

# Install dependencies
RUN npm ci --only=production

# Install go2rtc binary and dependencies (curl for HTTP checks and ffmpeg for snapshots)
ARG TARGETARCH
RUN apk add --no-cache curl ffmpeg \
	&& arch="${TARGETARCH:-amd64}" \
	&& if [ "$arch" = "amd64" ]; then \
		GO2RTC_URL="https://github.com/AlexxIT/go2rtc/releases/latest/download/go2rtc_linux_amd64"; \
	elif [ "$arch" = "arm64" ]; then \
		GO2RTC_URL="https://github.com/AlexxIT/go2rtc/releases/latest/download/go2rtc_linux_arm64"; \
	elif [ "$arch" = "arm" ]; then \
		GO2RTC_URL="https://github.com/AlexxIT/go2rtc/releases/latest/download/go2rtc_linux_arm"; \
	else \
		echo "Unsupported TARGETARCH: $arch" && exit 1; \
	fi \
	&& curl -L "$GO2RTC_URL" -o /usr/local/bin/go2rtc \
	&& chmod +x /usr/local/bin/go2rtc


# Copy source code
COPY src/ ./src/

# The port will be determined by the configuration from the API
# We're not exposing a specific port as it's dynamically assigned

# Start the application
CMD ["npm", "start"]