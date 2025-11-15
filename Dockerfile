# Use Node.js as the base image
FROM node:22-alpine

# Create app directory
WORKDIR /app

# Copy package.json and package-lock.json
COPY package*.json ./

# Install dependencies
RUN npm ci --only=production

# Install base utilities (curl for HTTP checks and ffmpeg kept for possible future use)
RUN apk add --no-cache curl ffmpeg


# Copy source code
COPY src/ ./src/

# The port will be determined by the configuration from the API
# We're not exposing a specific port as it's dynamically assigned

# Start the application
CMD ["npm", "start"]